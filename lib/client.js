/**
 * dsh-token-today —— 浏览器半侧（客户端插件 bundle）。
 *
 * 这个文件是**手写的** ModuleLoader bundle，不需要打包器：外壳启动时只注册
 * factory，模块体在首次物化时执行。externals 只用平台种子表里的 react，
 * 因此 package.json 的 dsh.client 不必声明 external。
 *
 * 界面：侧边栏页脚（用户名上方）一行「今日 38K tokens」，点击在同一位置上方
 * 弹出明细卡片（总用量 / 缓存命中 / 未缓存输入 / 缓存读取 / 输出）。
 * 数据来自宿主半侧注册的只读端点 /plugins/dsh-token-today/usage。
 */

window.__ModuleLoader__.load({
  id: 'dsh-token-today',
  factory: (require) => {
    // 与第一方 bundle 相同的 CJS 外壳：factory 在浏览器里被同步调用，返回模块导出。
    // 必须自己声明 exports/module —— 依赖环境注入会让 Node 把它误判成 CJS。
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const { useEffect, useRef, useState } = React
    const h = React.createElement

    /** 与宿主 lib/index.js 的 ROUTE_PATH 一致。 */
    const ENDPOINT = '/plugins/dsh-token-today/usage'
    const POLL_MS = 20000

    const CSS = `
/* 槽位锚点是 display:contents，真正的 flex 容器是它的父节点（.footerActions）；
   第二条选择器是不依赖 :has() 的兜底（按 CSS 模块类名子串匹配）。 */
div:has(> [data-slot="sidebar.footer.action"]),
[class*="footerActions"]{flex-wrap:wrap;align-content:flex-start}
.tt-wrap{position:relative;display:flex;flex-direction:column;flex:1 0 100%;width:100%;min-width:0;max-width:100%;box-sizing:border-box}
.tt-wrap.rail{flex:0 1 auto;width:auto}
.tt-line{display:flex;align-items:center;gap:6px;width:100%;height:30px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:30px;cursor:pointer;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-sizing:border-box}
.tt-line:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2))}
.tt-line:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.tt-label{flex:none;color:var(--dsw-alias-label-secondary)}
.tt-value{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.tt-wrap.rail .tt-line{justify-content:center;padding:0;font-size:11px;gap:4px}
.tt-card{position:absolute;bottom:calc(100% + 8px);left:0;right:0;z-index:60;box-sizing:border-box;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));box-shadow:0 10px 28px rgba(0,0,0,.18);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;text-align:left;cursor:default}
.tt-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding-bottom:8px;margin-bottom:6px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.tt-title{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600}
.tt-total{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.tt-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:2px 0}
.tt-row-label{color:var(--dsw-alias-label-secondary)}
.tt-row-value{font-variant-numeric:tabular-nums;white-space:nowrap}
.tt-foot{margin-top:8px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-secondary)}
`

    /** 卡片宽度：刚好放下「缓存读取  7,822,080 tok」这一行。 */
    const CARD_WIDTH = 260

    /** 侧边栏用的紧凑数字：38K / 1.2M。 */
    function compact(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return '0'
      if (n < 1000) return String(Math.trunc(n))
      if (n < 10000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`
      if (n < 1000000) return `${Math.round(n / 1000)}K`
      if (n < 10000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`
      return `${Math.round(n / 1000000)}M`
    }

    /** 卡片用的精确数字：8,019,220。 */
    function exact(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return '0'
      return Math.trunc(n).toLocaleString('en-US')
    }

    function clockOf(ms) {
      const value = Number(ms)
      if (!Number.isFinite(value) || value <= 0) return '—'
      const date = new Date(value)
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`
    }

    /**
     * 命中率文案：99.85% 不能四舍五入成 100%（那会骗人），所以 >99% 时保留一位小数。
     * @param rate - 0..1，或 null（当天还没有输入）。
     */
    function percentText(rate) {
      if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—'
      const value = rate * 100
      if (value >= 99.95) return '100%'
      if (value > 99) return `${value.toFixed(1)}%`
      return `${Math.round(value)}%`
    }

    /** 卡片标题前的数据库图标（对齐参考图）。 */
    function UsageIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': 'true' },
        h('ellipse', { cx: 8, cy: 3.6, rx: 5.1, ry: 2.05, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 }),
        h('path', { d: 'M2.9 3.6v8.7c0 1.13 2.28 2.05 5.1 2.05s5.1-.92 5.1-2.05V3.6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 }),
        h('path', { d: 'M2.9 8c0 1.13 2.28 2.05 5.1 2.05S13.1 9.13 13.1 8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 }))
    }

    function Row(label, value) {
      return h('div', { className: 'tt-row', key: label },
        h('span', { className: 'tt-row-label' }, label),
        h('span', { className: 'tt-row-value' }, value))
    }

    /**
     * 侧边栏页脚的一行 + 点击后的明细卡片。
     * @param props - 槽位注入的属性；`wide === false` 表示侧边栏处于收起态。
     */
    function TokenTodayRow(props) {
      const [open, setOpen] = useState(false)
      const [payload, setPayload] = useState(null)
      const [failed, setFailed] = useState(false)
      const [anchor, setAnchor] = useState(null)
      const rootRef = useRef(null)
      const rail = props?.wide === false

      // 轮询用量端点：切到前台立即刷新，页面隐藏时跳过。
      useEffect(() => {
        let alive = true
        const load = async () => {
          try {
            const response = await fetch(ENDPOINT, { credentials: 'same-origin', cache: 'no-store' })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const next = await response.json()
            if (!alive) return
            setPayload(next)
            setFailed(false)
          } catch {
            if (alive) setFailed(true)
          }
        }
        void load()
        const timer = setInterval(() => {
          if (document.visibilityState !== 'hidden') void load()
        }, POLL_MS)
        const onVisible = () => {
          if (document.visibilityState === 'visible') void load()
        }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive = false
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [])

      // 点外面 / Esc 关闭卡片。
      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          const node = rootRef.current
          if (node !== null && node.contains(event.target) === false) setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('mousedown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [open])

      // 卡片用 fixed 定位：绝对定位会被侧边栏的 overflow 裁掉（宽度/位置都不受控）。
      // 打开瞬间量一次行的位置，之后滚动/改窗口大小都重新量。
      useEffect(() => {
        if (!open) return undefined
        const remeasure = () => {
          const node = rootRef.current
          if (node !== null && typeof node.getBoundingClientRect === 'function') setAnchor(node.getBoundingClientRect())
        }
        remeasure()
        document.addEventListener('scroll', remeasure, true)
        return () => document.removeEventListener('scroll', remeasure, true)
      }, [open])

      function toggle() {
        if (open) {
          setOpen(false)
          return
        }
        const node = rootRef.current
        if (node !== null && typeof node.getBoundingClientRect === 'function') setAnchor(node.getBoundingClientRect())
        setOpen(true)
      }

      const cardStyle = anchor === null
        ? undefined
        : {
          position: 'fixed',
          left: Math.max(8, Math.min(anchor.left, (window.innerWidth || CARD_WIDTH + 16) - CARD_WIDTH - 8)),
          bottom: Math.max(8, (window.innerHeight || 0) - anchor.top + 8),
          width: CARD_WIDTH,
        }

      const today = payload?.today
      const total = Number(today?.total) || 0
      const hitRate = typeof today?.hitRate === 'number' ? today.hitRate : null
      const lineText = failed && payload === null ? '今日 —' : `今日 ${compact(total)} tokens`
      const tooltip = today === undefined
        ? '今日 Token 用量（等待宿主数据）'
        : `今日 Token 用量：${exact(total)} tok，统计自 ${clockOf(today.since)}。点击查看明细。`

      const rows = []
      if (open && today !== undefined) {
        rows.push(Row('缓存命中', percentText(hitRate)))
        rows.push(Row('未缓存输入', `${exact(today.input)} tok`))
        rows.push(Row('缓存读取', `${exact(today.cacheRead)} tok`))
        if ((Number(today.cacheWrite) || 0) > 0) rows.push(Row('写入缓存', `${exact(today.cacheWrite)} tok`))
        rows.push(Row('输出', `${exact(today.output)} tok`))
      }

      const card = open
        ? h('div', { className: 'tt-card', role: 'dialog', 'aria-label': '今日 Token 用量明细', style: cardStyle },
          h('div', { className: 'tt-head' },
            h('span', { className: 'tt-title' }, h(UsageIcon), 'Token 用量'),
            h('span', { className: 'tt-total' }, `${exact(total)} tok`)),
          today === undefined
            ? h('div', { className: 'tt-row' }, h('span', { className: 'tt-row-label' }, failed ? '暂时取不到数据（宿主端点不可用）' : '正在读取…'))
            : h(React.Fragment, null, ...rows),
          today === undefined
            ? null
            : h('div', { className: 'tt-foot' }, `今日 ${today.date ?? ''} · ${exact(today.calls)} 次请求 · ${clockOf(today.updatedAt)} 更新`))
        : null

      return h('div', { className: rail ? 'tt-wrap rail' : 'tt-wrap', ref: rootRef },
        h('button', {
          type: 'button',
          className: 'tt-line',
          title: tooltip,
          'aria-expanded': open ? 'true' : 'false',
          onClick: toggle,
        },
        h('span', { className: 'tt-label' }, '今日'),
        h('span', { className: 'tt-value' }, rail ? compact(total) : lineText.replace(/^今日\s*/, ''))),
        card)
    }

    const inject = ['slots']

    /**
     * 注册侧边栏页脚行。
     * @param ctx - 客户端插件上下文。
     */
    function apply(ctx) {
      const style = document.createElement('style')
      style.setAttribute('data-plugin', 'dsh-token-today')
      style.textContent = CSS
      document.head.appendChild(style)
      ctx.effect(() => () => style.remove(), 'token-today: styles')
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action',
        id: 'token-today',
        order: -10,
        label: '今日 Token 用量',
      }, TokenTodayRow))
    }

    exports.apply = apply
    exports.inject = inject
    /** 仅供自检脚本使用的纯函数（渲染路径不依赖）。 */
    exports.__test = { compact, exact, clockOf, percentText }
    return module.exports
  },
})
