/**
 * 宿主半侧自检：用量归一化、日历账本、端点响应、llm/stream 包裹语义。
 *   node test/host-check.mjs
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DayStore,
  createRouteHandler,
  createUsageTap,
  dayKey,
  hitRateOf,
  llmStreamDepth,
  normaliseUsage,
} from '../lib/index.js'

let checks = 0
let failures = 0

function check(label, condition, detail) {
  checks += 1
  if (condition) {
    console.log(`  ✓ ${label}`)
    return
  }
  failures += 1
  console.log(`  ✗ ${label}`)
  if (detail !== undefined) console.log(`      ${JSON.stringify(detail)}`)
}

function equal(label, actual, expected) {
  check(label, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}

// ── 1. 用量归一化 ─────────────────────────────────────────────────────────

console.log('\n[1] 用量归一化')
equal('DeepSeek 归一化字段换算', normaliseUsage({
  inputTokens: 96527,
  outputTokens: 100613,
  cacheReadTokens: 7822080,
  cacheWriteTokens: 0,
  totalTokens: 8019220,
}), { input: 96527, output: 100613, cacheRead: 7822080, cacheWrite: 0, reasoning: 0, total: 8019220 })

equal('缺少 totalTokens 时按公式补算', normaliseUsage({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 100 }), {
  input: 10, output: 5, cacheRead: 100, cacheWrite: 0, reasoning: 0, total: 115,
})

equal('垃圾输入归零', normaliseUsage({ inputTokens: -3, outputTokens: 'x', cacheReadTokens: Number.NaN }), {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0,
})

equal('缓存命中率 = 命中读取 / (未缓存 + 命中读取)', hitRateOf({ input: 96527, cacheRead: 7822080 }), 7822080 / 7918607)
equal('没有输入时命中率为 null', hitRateOf({ input: 0, cacheRead: 0 }), null)
check('本地日期键格式', /^\d{4}-\d{2}-\d{2}$/.test(dayKey(new Date())), dayKey(new Date()))

// ── 2. 账本 ───────────────────────────────────────────────────────────────

console.log('\n[2] 日历账本')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-today-'))
const file = path.join(dir, 'nested', 'usage.json')
let clock = new Date(2026, 9, 9, 10, 0, 0).getTime()
const store = new DayStore({ file, now: () => clock })

store.record({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 }, { sessionId: 'session-a', model: 'deepseek-flash' })
store.record({ inputTokens: 50, outputTokens: 10, cacheReadTokens: 950 }, { sessionId: 'session-b' })
let snapshot = store.snapshot('session-a')
equal('当日合计', {
  input: snapshot.today.input,
  output: snapshot.today.output,
  cacheRead: snapshot.today.cacheRead,
  calls: snapshot.today.calls,
  total: snapshot.today.total,
}, { input: 150, output: 30, cacheRead: 1850, calls: 2, total: 2030 })
equal('命中率按当日算', Math.round(snapshot.today.hitRate * 100), Math.round((1850 / 2000) * 100))
equal('本会话单独累计', snapshot.session, { total: 1020, input: 100, output: 20, cacheRead: 900, cacheWrite: 0, calls: 1 })
check('日期键 = 今天', snapshot.today.date === dayKey(new Date(clock)), snapshot.today.date)

store.flush()
const reloaded = new DayStore({ file, now: () => clock })
equal('落盘后重新加载数字不变', reloaded.snapshot().today.total, 2030)

// 跨天：新的一天从零开始
clock = new Date(2026, 9, 10, 9, 0, 0).getTime()
store.record({ inputTokens: 7, outputTokens: 3 }, { sessionId: 'session-a' })
snapshot = store.snapshot('session-a')
check('跨天后进入新的一天', snapshot.today.date === dayKey(new Date(clock)) && snapshot.today.total === 10, snapshot.today)
equal('新的一天没有缓存读取 → 命中率 0%', snapshot.today.hitRate, 0)

// 保留窗口：滚 20 天后旧日期被清理
for (let index = 0; index < 20; index += 1) {
  clock = new Date(2026, 9, 11 + index, 9, 0, 0).getTime()
  store.record({ inputTokens: 1 }, {})
}
store.flush()
const kept = JSON.parse(fs.readFileSync(file, 'utf8'))
check('账本只保留最近 14 天', Object.keys(kept.days).length <= 14, Object.keys(kept.days).length)

// ── 3. HTTP 端点 ──────────────────────────────────────────────────────────

console.log('\n[3] HTTP 端点')
// 让“今天”这一桶里有一条 session-a 的记录，验证会话维度透出。
store.record({ inputTokens: 5, outputTokens: 5 }, { sessionId: 'session-a' })
const handler = createRouteHandler(store)
function fakeResponse() {
  return {
    status: null,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(body) {
      this.body = body ?? ''
    },
  }
}

const okResponse = fakeResponse()
handler({ method: 'GET', url: '/plugins/dsh-token-today/usage?session=session-a' }, okResponse)
const payload = JSON.parse(okResponse.body)
check('GET 返回 200 + JSON', okResponse.status === 200 && okResponse.headers['content-type'].startsWith('application/json'), okResponse.status)
check('响应带 no-store', okResponse.headers['cache-control'] === 'no-store', okResponse.headers)
check('响应含今日与指定会话', typeof payload.today.total === 'number' && payload.session !== null, payload)

const headResponse = fakeResponse()
handler({ method: 'HEAD', url: '/plugins/dsh-token-today/usage' }, headResponse)
check('HEAD 返回 200 且空体', headResponse.status === 200 && headResponse.body === '', headResponse.status)

const badResponse = fakeResponse()
handler({ method: 'POST', url: '/plugins/dsh-token-today/usage' }, badResponse)
check('POST 返回 405', badResponse.status === 405, badResponse.status)

// ── 4. llm/stream 包裹 ────────────────────────────────────────────────────

console.log('\n[4] llm/stream 包裹')
async function* source() {
  try {
    yield { type: 'text-delta', text: 'hi' }
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 } }
    yield { type: 'finish' }
  } finally {
    sourceClosed = true
  }
}
let sourceClosed = false

const recorded = []
const tap = createUsageTap((usage, options) => recorded.push({ usage, options }))
const chunks = []
for await (const chunk of tap({ model: 'deepseek-flash', sessionId: 's1' }, () => source())) chunks.push(chunk)
equal('chunk 原样透传', chunks.map((chunk) => chunk.type), ['text-delta', 'usage', 'finish'])
check('记账一次且拿到 usage', recorded.length === 1 && recorded[0].usage.inputTokens === 100, recorded)
equal('记账带上下文', { model: recorded[0].options.model, sessionId: recorded[0].options.sessionId }, { model: 'deepseek-flash', sessionId: 's1' })

// 消费方提前 break：仍要记账，并关闭下游流
sourceClosed = false
recorded.length = 0
for await (const chunk of tap({ model: 'm' }, () => source())) {
  if (chunk.type === 'usage') break
}
check('提前 break 仍记账', recorded.length === 1, recorded.length)
check('提前 break 关闭了下游流', sourceClosed === true, sourceClosed)

// 嵌套包装路由：内层监听器不得重复记账
const outerRecords = []
const innerRecords = []
const outerTap = createUsageTap((usage) => outerRecords.push(usage))
const innerTap = createUsageTap((usage) => innerRecords.push(usage))
async function* wrappingAdapter() {
  // 模拟包装路由：在自己的流体内再发起一次 llm.stream()
  for await (const chunk of innerTap({ model: 'inner' }, () => source())) {
    if (chunk.type === 'finish') break
  }
  yield* source()
}
for await (const _chunk of outerTap({ model: 'outer' }, () => wrappingAdapter())) {
  /* 消费到底 */
}
equal('外层记一次', outerRecords.length, 1)
equal('内层不重复记账', innerRecords.length, 0)
check('嵌套标记在消费上下文内可见', llmStreamDepth.getStore() === undefined, 'root 上下文不应残留标记')

console.log(`\n结果：${checks - failures}/${checks} 通过`)
if (failures > 0) {
  console.log(`失败 ${failures} 项`)
  process.exitCode = 1
}
