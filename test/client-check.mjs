/**
 * 浏览器半侧自检：不打开浏览器，用迷你 React + DOM/fetch 桩把侧边栏组件真的渲染一遍。
 *   node test/client-check.mjs
 *
 * 覆盖：bundle 格式（ModuleLoader 注册 → factory → 导出）、槽位注册参数、
 * 成功路径渲染（侧边栏一行 + 点击后的明细卡片）、失败路径降级、收起态。
 */

import { pathToFileURL } from 'node:url'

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
  if (detail !== undefined) console.log(`      ${JSON.stringify(detail, null, 0)}`)
}

/** 迷你 React：够用即可 —— createElement / Fragment / useState / useRef / useEffect。 */
function createMiniReact() {
  const state = { hooks: [], cursor: 0, pending: [], component: null, props: null, tree: null }

  function render() {
    state.cursor = 0
    state.pending = []
    state.tree = state.component(state.props)
  }

  const React = {
    Fragment: Symbol('react.fragment'),
    createElement(type, props, ...children) {
      const normalized = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
      const element = { type, props: { ...(props ?? {}), children: normalized } }
      // 把 ref 接到假节点上，好让组件量到「行」的位置（卡片的 fixed 定位依赖它）。
      const ref = props?.ref
      if (typeof type === 'string' && ref !== null && typeof ref === 'object') {
        ref.current = {
          getBoundingClientRect: () => ({ left: 12, right: 252, top: 812, bottom: 842, width: 240, height: 30 }),
          contains: () => false,
        }
      }
      return element
    },
    useState(initial) {
      const index = state.cursor
      state.cursor += 1
      if (!(index in state.hooks)) state.hooks[index] = typeof initial === 'function' ? initial() : initial
      return [state.hooks[index], (next) => {
        state.hooks[index] = typeof next === 'function' ? next(state.hooks[index]) : next
        render()
      }]
    },
    useRef(initial) {
      const index = state.cursor
      state.cursor += 1
      if (!(index in state.hooks)) state.hooks[index] = { current: initial }
      return state.hooks[index]
    },
    useEffect(effect, deps) {
      const index = state.cursor
      state.cursor += 1
      const previous = state.hooks[index]
      const changed = previous === undefined
        || deps === undefined
        || previous.deps === undefined
        || deps.length !== previous.deps.length
        || deps.some((value, position) => value !== previous.deps[position])
      if (!changed) return
      if (typeof previous?.cleanup === 'function') previous.cleanup()
      const record = { deps, effect, cleanup: undefined }
      state.hooks[index] = record
      state.pending.push(record)
    },
  }

  return {
    React,
    mount(component, props) {
      state.component = component
      state.props = props
      render()
      return state.tree
    },
    get tree() {
      return state.tree
    },
    /** 跑掉当前挂起的 effect，并让其中的 promise 结算完。 */
    async flush() {
      const list = state.pending
      state.pending = []
      for (const record of list) {
        const cleanup = record.effect()
        if (typeof cleanup === 'function') record.cleanup = cleanup
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
    unmount() {
      for (const hook of state.hooks) {
        if (typeof hook?.cleanup === 'function') hook.cleanup()
      }
    },
  }
}

/** 收集渲染树里的所有字符串，用 | 连接，便于断言顺序与内容。 */
function texts(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) texts(child, out)
    return out
  }
  if (typeof node === 'object' && node.props !== undefined) texts(node.props.children, out)
  return out
}

function findByClass(node, className) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByClass(child, className)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(className)) return node
  return findByClass(node.props?.children, className)
}

// ── 环境桩 ────────────────────────────────────────────────────────────────

const styleTags = []
const listeners = []
globalThis.document = {
  visibilityState: 'visible',
  head: { appendChild: (element) => styleTags.push(element) },
  createElement: () => ({
    textContent: '',
    removed: false,
    setAttribute() {},
    remove() {
      this.removed = true
    },
  }),
  addEventListener: (type) => listeners.push(type),
  removeEventListener: () => {},
}

const PAYLOAD = {
  version: 1,
  now: Date.now(),
  today: {
    date: '2026-10-09',
    input: 96527,
    output: 100613,
    cacheRead: 7822080,
    cacheWrite: 0,
    reasoning: 0,
    total: 8019220,
    calls: 42,
    hitRate: 7822080 / (96527 + 7822080),
    since: Date.now() - 3600_000,
    updatedAt: Date.now(),
  },
  session: null,
}

let fetchMode = 'ok'
let fetchCalls = 0
globalThis.fetch = async () => {
  fetchCalls += 1
  if (fetchMode === 'fail') throw new Error('connect ECONNREFUSED')
  return { ok: true, status: 200, json: async () => PAYLOAD }
}

// 载入 bundle：文件以 window.__ModuleLoader__.load(...) 自注册
const loaded = []
globalThis.window = { __ModuleLoader__: { load: (entry) => loaded.push(entry) }, innerWidth: 1280, innerHeight: 900 }
await import(pathToFileURL(new URL('../lib/client.js', import.meta.url).pathname.replace(/^\//, '')).href)

console.log('\n[1] bundle 格式')
check('注册了一次 ModuleLoader entry', loaded.length === 1, loaded.length)
const entry = loaded[0]
check('entry.id 等于包名', entry?.id === 'dsh-token-today', entry?.id)
check('entry 带 factory', typeof entry?.factory === 'function')

function instantiate() {
  const mini = createMiniReact()
  const exports = entry.factory((id) => {
    if (id === 'react') return mini.React
    throw new Error(`unexpected require(${id})`)
  })
  return { mini, exports }
}

const first = instantiate()
check('导出 apply / inject', typeof first.exports.apply === 'function' && Array.isArray(first.exports.inject), Object.keys(first.exports))
check('inject 只依赖 slots', JSON.stringify(first.exports.inject) === '["slots"]', first.exports.inject)

console.log('\n[1b] 数值格式化')
const fmt = first.exports.__test
check('紧凑数字：38K / 1.2M / 8M', fmt.compact(38000) === '38K' && fmt.compact(1234567) === '1.2M' && fmt.compact(8019220) === '8M', [fmt.compact(38000), fmt.compact(1234567), fmt.compact(8019220)])
check('精确数字带千分位', fmt.exact(8019220) === '8,019,220', fmt.exact(8019220))
check('99.85% 不显示成 100%', fmt.percentText(0.9985) === '99.9%', fmt.percentText(0.9985))
check('99.96% 显示 100%', fmt.percentText(0.9996) === '100%', fmt.percentText(0.9996))
check('无输入时显示 —', fmt.percentText(null) === '—', fmt.percentText(null))
check('时间格式化', /^\d{2}:\d{2}:\d{2}$/.test(fmt.clockOf(Date.now())), fmt.clockOf(Date.now()))

console.log('\n[2] 槽位注册')
const registrations = []
const injected = []
const effects = []
const ctx = {
  effect(callback, label) {
    const dispose = callback()
    effects.push({ label, dispose })
    return dispose
  },
  slots: {
    inject(key, callback) {
      injected.push(key)
      return callback()
    },
    register(registration, Component) {
      registrations.push({ registration, Component })
      return () => {}
    },
  },
}
first.exports.apply(ctx)
check('inject 的是 sidebar.footer.action', JSON.stringify(injected) === '["sidebar.footer.action"]', injected)
check('注册参数齐备', registrations.length === 1
  && registrations[0].registration.name === 'sidebar.footer.action'
  && registrations[0].registration.id === 'token-today'
  && typeof registrations[0].registration.order === 'number', registrations.map((item) => item.registration))
check('组件是函数组件', typeof registrations[0].Component === 'function')
check('样式已注入且登记了清理 effect', styleTags.length === 1 && effects.length === 1, { styles: styleTags.length, effects: effects.length })
const injectedCss = styleTags[0]?.textContent ?? ''
check('不再用 CSS order 抢位置（由注册顺序决定）', injectedCss.includes('order:-1') === false, injectedCss.slice(0, 80))
check('容器换行 + 条目满宽（每行一条）', injectedCss.includes('div:has(> [data-slot="sidebar.footer.action"])') && injectedCss.includes('[class*="footerActions"]{flex-wrap:wrap') && injectedCss.includes('flex:1 0 100%'), injectedCss.slice(0, 260))
check('收起态不吃满整行', injectedCss.includes('.tt-wrap.rail{flex:0 1 auto'), injectedCss.slice(0, 260))

console.log('\n[3] 成功路径渲染')
const TokenRow = registrations[0].Component
first.mini.mount(TokenRow, { wide: true })
await first.mini.flush()
const lineText = texts(first.mini.tree).join('|')
check('侧边栏显示“今日 … tokens”', lineText.includes('今日') && lineText.includes('8M tokens'), lineText)
check('轮询调用了宿主端点', fetchCalls >= 1, fetchCalls)
check('没渲染卡片（未点击）', findByClass(first.mini.tree, 'tt-card') === undefined)

const button = findByClass(first.mini.tree, 'tt-line')
check('找到可点击的行', button !== undefined && typeof button.props.onClick === 'function')
check('行带 title 提示（含统计起点）', typeof button?.props?.title === 'string' && button.props.title.includes('统计自'), button?.props?.title)
check('行是 button 且有 aria-expanded', button?.type === 'button' && button.props['aria-expanded'] === 'false')

button.props.onClick()
const cardText = texts(first.mini.tree).join('|')
const card = findByClass(first.mini.tree, 'tt-card')
check('点击后渲染卡片', card !== undefined)
check('卡片标题与总量', cardText.includes('Token 用量') && cardText.includes('8,019,220 tok'), cardText)
check('缓存命中 99%', cardText.includes('缓存命中') && cardText.includes('99%'), cardText)
check('未缓存输入 96,527 tok', cardText.includes('未缓存输入') && cardText.includes('96,527 tok'), cardText)
check('缓存读取 7,822,080 tok', cardText.includes('缓存读取') && cardText.includes('7,822,080 tok'), cardText)
check('输出 100,613 tok', cardText.includes('输出') && cardText.includes('100,613 tok'), cardText)
check('没有缓存写入时不显示该行', cardText.includes('写入缓存') === false, cardText)
check('卡片脚注含请求次数与更新时间', cardText.includes('42 次请求') && cardText.includes('更新'), cardText)
check('展开后 aria-expanded 变 true', findByClass(first.mini.tree, 'tt-line').props['aria-expanded'] === 'true')
check('卡片用 fixed 定位（不会被侧边栏裁掉）', card?.props?.style?.position === 'fixed' && card?.props?.style?.width === 260, card?.props?.style)
check('卡片贴在行上方、左缘对齐', card?.props?.style?.left === 12 && card?.props?.style?.bottom === 96, card?.props?.style)

// 重新取一次按钮：每次渲染 onClick 都会带上当前 open 状态。
findByClass(first.mini.tree, 'tt-line').props.onClick()
check('再次点击关闭卡片', findByClass(first.mini.tree, 'tt-card') === undefined)

console.log('\n[4] 收起态（侧边栏 rail）')
first.mini.unmount()
registrations.length = 0
first.mini.mount(TokenRow, { wide: false })
await first.mini.flush()
const railWrap = findByClass(first.mini.tree, 'tt-wrap')
const railText = texts(first.mini.tree).join('|')
check('外层带 rail 类', typeof railWrap?.props?.className === 'string' && railWrap.props.className.includes('rail'), railWrap?.props?.className)
check('收起态只显示紧凑数字', railText.includes('8M') && railText.includes('tokens') === false, railText)

console.log('\n[5] 失败路径降级')
const second = instantiate()
const failedEffects = []
second.exports.apply({
  effect: (callback) => callback(),
  slots: {
    inject: (_key, callback) => callback(),
    register: (registration, Component) => {
      failedEffects.push(Component)
      return () => {}
    },
  },
})
fetchMode = 'fail'
second.mini.mount(failedEffects[0], { wide: true })
await second.mini.flush()
const failedText = texts(second.mini.tree).join('|')
check('端点不可用时显示“今日 —”', failedText.includes('今日') && failedText.includes('—'), failedText)

// 卸载两个实例：清掉轮询定时器，测试进程才能自然退出。
first.mini.unmount()
second.mini.unmount()

console.log(`\n结果：${checks - failures}/${checks} 通过`)
if (failures > 0) {
  console.log(`失败 ${failures} 项`)
  process.exitCode = 1
}
