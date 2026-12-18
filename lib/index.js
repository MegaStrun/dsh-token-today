/**
 * dsh-token-today —— 侧边栏「今日 Token 用量」插件的宿主半侧。
 *
 * 职责三件：
 *  1. 挂 `llm/stream` 瀑布，捕获每次模型调用结束时的 usage 块（宿主已把各厂商
 *     的用量归一化成 TokenUsage：inputTokens = 未缓存输入、cacheReadTokens =
 *     命中缓存的读取量、cacheWriteTokens = 写入缓存量、outputTokens = 输出）；
 *  2. 按【本地日期】累加进一个很小的账本，落盘在
 *     `$DSH_HOME/storages/token-today/usage.json`，跨重启保留当天数字；
 *  3. 注册一个只读 HTTP 端点 `/plugins/dsh-token-today/usage`，
 *     给浏览器半侧的侧边栏卡片取数（客户端插件不能直接读磁盘）。
 *
 * 只统计、不干扰：流原样透传，任何异常都只警告，不影响模型调用。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'

export const name = 'token-today'

/** 需要 webServer 才能把数字交给浏览器半侧。 */
export const inject = ['webServer']

/** 浏览器半侧取数的路径（与 lib/client.js 里的常量保持一致）。 */
export const ROUTE_PATH = '/plugins/dsh-token-today/usage'

const STORE_VERSION = 1
const KEEP_DAYS = 14
const WRITE_DEBOUNCE_MS = 2000

/**
 * 嵌套调用标记：包装型路由适配器会在自己的 stream() 体内再调 ctx.llm.stream()，
 * 于是同一次请求会沿瀑布走多层，每层都记一次就会成倍虚高。用 AsyncLocalStorage
 * 标记「正在被本插件消费的流」，内层监听器读到标记就直接透传、不再记账。
 * （与 dsh-cost-meter 的处理一致；按异步上下文隔离，并发请求互不影响。）
 */
export const llmStreamDepth = new AsyncLocalStorage()

// ── 纯函数：路径、日期、用量归一化 ────────────────────────────────────────

/** $DSH_HOME（桌面端一定设置了；缺失时退回 ~/.dsh）。 */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return path.join(os.homedir(), '.dsh')
}

/** 账本文件路径。 */
export function storePath(home = dshHome()) {
  return path.join(home, 'storages', 'token-today', 'usage.json')
}

/** 本地日期键 YYYY-MM-DD（按用户所在时区的“今天”，不是 UTC）。 */
export function dayKey(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

const count = (value) => (Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0)

/**
 * 把宿主归一化的 TokenUsage 折成账本里的六个桶。
 * total 优先用适配器给出的 totalTokens（DeepSeek 适配器为
 * input + output + cacheRead + cacheWrite），缺失时按同一公式补算。
 * @param usage - llm/stream 的 usage 块。
 * @returns 六个非负整数桶。
 */
export function normaliseUsage(usage) {
  const input = count(usage?.inputTokens)
  const output = count(usage?.outputTokens)
  const cacheRead = count(usage?.cacheReadTokens)
  const cacheWrite = count(usage?.cacheWriteTokens)
  const reasoning = count(usage?.reasoningTokens)
  const declared = count(usage?.totalTokens)
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
    total: declared > 0 ? declared : input + output + cacheRead + cacheWrite,
  }
}

const BUCKETS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'total']

function emptyTotals(at) {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, calls: 0, since: at, updatedAt: at }
}

function emptyDay(at) {
  return { ...emptyTotals(at), date: dayKey(new Date(at)), sessions: {} }
}

function addUsage(target, usage, at) {
  for (const bucket of BUCKETS) target[bucket] += usage[bucket]
  target.calls += 1
  target.updatedAt = at
}

/**
 * 缓存命中率：命中读取 / (未缓存输入 + 命中读取)。
 * 没有输入时返回 null（界面显示 “—” 而不是假的 0% 或 100%）。
 */
export function hitRateOf(totals) {
  const denominator = count(totals?.input) + count(totals?.cacheRead)
  if (denominator === 0) return null
  return count(totals?.cacheRead) / denominator
}

// ── 账本 ──────────────────────────────────────────────────────────────────

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && parsed.days !== null && typeof parsed.days === 'object') {
      return { version: STORE_VERSION, days: parsed.days }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') console.warn(`[dsh-token-today] 账本读取失败，改用空账本：${error?.message ?? error}`)
  }
  return { version: STORE_VERSION, days: {} }
}

/**
 * 日历账本：每天一个桶，另外按 sessionId 记一份，便于以后显示“本会话”。
 * 所有写盘都做原子替换（临时文件 + rename），并按 KEEP_DAYS 清理旧日期。
 */
export class DayStore {
  #file
  #now
  #state
  #timer = null

  constructor({ file = storePath(), now = Date.now } = {}) {
    this.#file = file
    this.#now = now
    this.#state = readState(file)
    this.#prune()
  }

  get file() {
    return this.#file
  }

  /** 记一次模型调用。 */
  record(usage, { sessionId, model, provider } = {}) {
    const at = this.#now()
    const key = dayKey(new Date(at))
    let day = this.#state.days[key]
    if (day === undefined || day.date !== key) {
      day = emptyDay(at)
      this.#state.days[key] = day
    }
    const normalised = normaliseUsage(usage)
    addUsage(day, normalised, at)
    const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : '(unknown)'
    const session = day.sessions[id] ?? (day.sessions[id] = emptyTotals(at))
    addUsage(session, normalised, at)
    if (typeof model === 'string' && model !== '') day.model = model
    if (typeof provider === 'string' && provider !== '') day.provider = provider
    this.#prune()
    this.scheduleWrite()
    return normalised
  }

  /** 延迟合并写盘（流式响应很密集，不必每次都落盘）。 */
  scheduleWrite() {
    if (this.#timer !== null) return
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.flush()
    }, WRITE_DEBOUNCE_MS)
    this.#timer.unref?.()
  }

  /** 立即写盘。 */
  flush() {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    const payload = JSON.stringify({ version: STORE_VERSION, days: this.#state.days })
    const directory = path.dirname(this.#file)
    try {
      fs.mkdirSync(directory, { recursive: true })
      const temporary = `${this.#file}.tmp`
      fs.writeFileSync(temporary, payload, 'utf8')
      fs.renameSync(temporary, this.#file)
    } catch (error) {
      console.warn(`[dsh-token-today] 账本写入失败：${error?.message ?? error}`)
    }
  }

  /** 给浏览器半侧的只读快照。 */
  snapshot(sessionId) {
    const at = this.#now()
    const key = dayKey(new Date(at))
    const day = this.#state.days[key] ?? emptyDay(at)
    const today = {
      date: key,
      input: count(day.input),
      output: count(day.output),
      cacheRead: count(day.cacheRead),
      cacheWrite: count(day.cacheWrite),
      reasoning: count(day.reasoning),
      total: count(day.total),
      calls: count(day.calls),
      hitRate: hitRateOf(day),
      since: count(day.since) || at,
      updatedAt: count(day.updatedAt) || at,
      model: typeof day.model === 'string' ? day.model : undefined,
      provider: typeof day.provider === 'string' ? day.provider : undefined,
    }
    const session = typeof sessionId === 'string' && sessionId !== '' ? day.sessions?.[sessionId] : undefined
    return {
      version: STORE_VERSION,
      now: at,
      today,
      session: session === undefined ? null : {
        total: count(session.total),
        input: count(session.input),
        output: count(session.output),
        cacheRead: count(session.cacheRead),
        cacheWrite: count(session.cacheWrite),
        calls: count(session.calls),
      },
    }
  }

  /** 只保留最近 KEEP_DAYS 天。 */
  #prune() {
    const keys = Object.keys(this.#state.days).sort()
    if (keys.length <= KEEP_DAYS) return
    for (const key of keys.slice(0, keys.length - KEEP_DAYS)) delete this.#state.days[key]
  }
}

// ── llm/stream 监听器 ─────────────────────────────────────────────────────

/**
 * 生成 `llm/stream` 瀑布监听器：透传下游所有 chunk，只在流结束（或消费方提前
 * 中断）时把最后见到的 usage 块交给 account。
 * @param account - (usage, options) => void。
 * @returns 宿主监听器 (options, next) => AsyncIterable。
 */
export function createUsageTap(account) {
  return (options, next) => {
    const downstream = next()
    // 嵌套内层：外层已经在记账，这里直接透传。
    if (llmStreamDepth.getStore() !== undefined) return downstream
    return (async function* tokenTodayStream() {
      let usage = null
      const iterator = downstream[Symbol.asyncIterator]()
      let completed = false
      try {
        for (;;) {
          // 在标记内拉取下游：下游适配器体内再发起的 ctx.llm.stream()
          // 会继承标记，其监听器判定为嵌套而不重复记账。
          const result = await llmStreamDepth.run(1, () => iterator.next())
          if (result.done === true) break
          const chunk = result.value
          if (chunk !== null && chunk !== undefined && chunk.type === 'usage' && chunk.usage != null) usage = chunk.usage
          yield chunk
        }
        completed = true
      } finally {
        // 消费方提前退出（break/异常）时要显式关闭下游，否则上游 HTTP 流会悬挂。
        if (!completed) {
          try {
            await iterator.return?.()
          } catch {
            /* 关闭失败不影响已捕获的 usage */
          }
        }
        if (usage !== null) {
          try {
            account(usage, options)
          } catch (error) {
            console.warn(`[dsh-token-today] 记录用量失败：${error?.message ?? error}`)
          }
        }
      }
    })()
  }
}

/** HTTP 端点：只读 JSON，永不缓存。 */
export function createRouteHandler(store) {
  return (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' })
        res.end('method not allowed')
        return
      }
      const url = new URL(req.url ?? ROUTE_PATH, 'http://127.0.0.1')
      const body = JSON.stringify(store.snapshot(url.searchParams.get('session') ?? undefined))
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      })
      res.end(req.method === 'HEAD' ? undefined : body)
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`token-today: ${error?.message ?? error}`)
    }
  }
}

/**
 * 插件入口：挂用量采集、注册取数端点。
 * @param ctx - 宿主上下文（已保证 webServer 存在）。
 */
export function apply(ctx) {
  const store = new DayStore()
  ctx.on('llm/stream', createUsageTap((usage, options) => {
    store.record(usage, {
      sessionId: typeof options?.sessionId === 'string' ? options.sessionId : undefined,
      model: typeof options?.model === 'string' ? options.model : undefined,
      provider: typeof options?.provider === 'string' ? options.provider : undefined,
    })
  }))
  // 路由必须挂在插件自己的 effect 上：否则热重载时旧路由不会被回收，
  // 新实例注册同一路径会因“路由重复”直接失败。
  ctx.effect(() => {
    const disposeRoute = ctx.webServer.register({ kind: 'exact', path: ROUTE_PATH, handler: createRouteHandler(store) })
    return () => disposeRoute()
  }, 'token-today: usage route')
  ctx.effect(() => () => store.flush(), 'token-today: flush ledger on dispose')
  console.log(`[dsh-token-today] 已加载，账本：${store.file}`)
}
