# dsh-token-today

DeepSeek Harness 插件：在**侧边栏用户名上方**显示一行「今日 38K tokens」，**点击**在同一位置上方弹出明细卡片：

```
🗄 Token 用量            8,019,220 tok
─────────────────────────────────────
缓存命中                          99%
未缓存输入                   96,527 tok
缓存读取                  7,822,080 tok
输出                        100,613 tok
─────────────────────────────────────
今日 2026-10-09 · 42 次请求 · 17:45:12 更新
```

只用真实用量，不估算、不报价：数字直接来自宿主 `llm/stream` 每次模型调用结束时的 `usage` 块。

## 1. 它怎么工作

```
llm/stream 瀑布 ──► 宿主半侧 lib/index.js
                     ├─ 捕获 usage（inputTokens / cacheReadTokens / outputTokens …）
                     ├─ 按【本地日期】累加到 $DSH_HOME/storages/token-today/usage.json
                     └─ 注册只读端点 GET /plugins/dsh-token-today/usage
                                   ▲
                   浏览器半侧 lib/client.js（侧边栏一行 + 点击卡片，20 秒轮询，页面隐藏时不轮询）
```

几个刻意的取舍：

- **只统计，不干预**：`llm/stream` 的 chunk 原样透传，记账失败只打警告，绝不影响模型调用。
- **嵌套包装路由只记一次**：包装型路由会在自己的流体内再调一次 `ctx.llm.stream()`，用 `AsyncLocalStorage` 标记把内层判为嵌套，避免同一次请求记成 2–3 份。
- **跨重启保留当天数字**：账本落盘、原子替换写入，只保留最近 14 天。
- **零运行时依赖**：宿主半侧只用 Node 内建模块；浏览器半侧只 `require('react')`（平台种子表里的模块），不需要打包器，`lib/client.js` 是手写的 ModuleLoader bundle。

## 2. 安装

装到当前 profile，推荐直接从 GitHub 安装——在 DeepSeek Harness 的
**插件 → 添加插件** 中填入本仓库的 Git 地址：

```
https://github.com/MegaStrun/dsh-token-today
```

其他方式：

- 桌面端 **设置 → 插件** → 从本地路径安装本目录；
- 或命令行：`dsh plugin --profile <profile> add <Git 地址或本目录绝对路径>`，随后按提示重启；
- 手工接线见 `dsh-zotero/README.md` 的"方式 B"，把包名换成 `dsh-token-today` 即可。

安装后 `package.json` 会多出 `dsh-token-today` 依赖，bundle 列表带上本包（补丁见 `cordis.patch.yml`）。

### 更新已装好的版本

- **用 Git 地址安装**：pnpm 会把版本钉到具体 commit；要更新时在插件管理器里卸载后重新添加一次即可拉取最新代码。
- **用 `link:` 安装**（推荐开发时）：`node_modules/dsh-token-today` 只是指向本目录的联接，改完源码**不用重装**——`lib/client.js`（界面）按文件时间戳换 revision，由客户端 HMR 自动重载；`lib/index.js`（宿主逻辑）的改动**需要重启 DSH**，宿主按 URL 缓存 ESM 模块，热重载不会重新导入工作区文件。
  安装方式：在插件管理器里用 `link:<本目录绝对路径>` 作为安装源。
- **用 `file:` 安装**：pnpm 把内容复制进 profile，且认为「同版本 = 已最新」，改了文件也不会重取。此时要么把 `package.json` 的 `version` 升一位再重装，要么改用上面的 `link:` 方式。

## 3. 指标口径

| 卡片行 | 来源 | 含义 |
| --- | --- | --- |
| Token 用量 | `totalTokens` | 未缓存输入 + 缓存读取 + 写入缓存 + 输出（等于你截图里的 8,019,220） |
| 缓存命中 | `cacheReadTokens / (inputTokens + cacheReadTokens)` | 输入侧命中缓存的比例；当天还没有输入时显示 `—` |
| 未缓存输入 | `inputTokens` | 未命中缓存、按原价计费的输入 |
| 缓存读取 | `cacheReadTokens` | 命中缓存被读取的 token |
| 写入缓存 | `cacheWriteTokens` | 仅在大于 0 时显示（部分厂商计此项） |
| 输出 | `outputTokens` | 模型生成（含推理）token |

侧边栏数字用紧凑写法（`38K` / `1.2M` / `8M`），卡片里是带千分位的精确值。

## 4. 自检

```bash
node test/host-check.mjs     # 27 项：用量归一化、日历账本、端点、llm/stream 包裹与嵌套去重
node test/client-check.mjs   # 34 项：bundle 格式、数值格式化、槽位注册、点击展开卡片、收起态、失败降级
```

浏览器半侧的测试用了一个迷你 React + DOM/fetch 桩，会把侧边栏组件真的渲染一遍并断言卡片里的每一行文字——不需要开浏览器。

## 5. 已知边界

- **从装上那一刻开始计数**：历史用量不回填（会话日志是 zstd 压缩的多帧格式，回填代价大于收益）。卡片脚注的“统计自”就是当天的起点。
- 只统计本机这个 DSH 实例发出的模型调用；换 profile 或换机器各自一份账本。
- 取数端点 `/plugins/dsh-token-today/usage` 走的是宿主 exact 路由，**不经过 Web 端的令牌鉴权**（浏览器同源 fetch 才能取到）。它只回传 token 计数，不含任何密钥或论文内容；若你介意，可以把 `ROUTE_PATH` 换成一个含随机串的路径。
- 卡片没有图表，只列数字——这是刻意的：要的就是“一眼看完”。
- 与 `dsh-cost-meter` 可以共存（两者都挂 `llm/stream`，各自独立记账），但没必要同时开两个侧边栏用量显示。

## 6. 目录结构

```
dsh-token-today/
├── cordis.patch.yml      # bundle 补丁：插入一行宿主插件
├── package.json          # dsh.bundle.patch + dsh.client.platform = web
├── lib/
│   ├── index.js          # 宿主半侧：usage 采集、日历账本、只读端点
│   └── client.js         # 浏览器半侧：侧边栏一行 + 点击卡片（手写 bundle）
└── test/
    ├── host-check.mjs
    └── client-check.mjs
```

## 7. License

MIT
