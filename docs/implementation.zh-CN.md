# 实现过程详解

[English](implementation.md) | **简体中文**

本文说明 Browser MCP Connector 的设计取舍、各模块实现、通信协议、踩过的坑和测试方法。使用方法见根目录 [README](../README.zh-CN.md)。

## 1. 目标与约束

**目标**：让 Cursor 能读取用户当前在 Edge 里打开的网页（文本、DOM、选中元素、console、网络请求、截图）。

**核心约束**：

- Cursor 的 MCP 主流传输是 `stdio`（由 Cursor 拉起子进程），或 HTTP/SSE。
- 浏览器扩展（MV3）不能监听端口，也不能作为 stdio 子进程运行，所以扩展无法自己当 MCP Server。
- 因此需要一个本地中转进程：对 Cursor 说 MCP，对扩展说 WebSocket。

**方案选择**：WebSocket，而不是 Native Messaging。

| | WebSocket（采用） | Native Messaging |
| --- | --- | --- |
| 配置 | 无需注册 host manifest / 注册表 | Windows 需写注册表、写 host manifest，并绑定扩展 ID |
| 调试 | 直接用 ws 客户端即可模拟扩展 | 调试困难 |
| 连接方向 | 扩展主动连本机服务 | 浏览器拉起本机程序 |
| 缺点 | 本机服务必须先运行；本机端口需防滥用 | — |

“服务必须先运行”的缺点在本项目中被消除：MCP 进程本身就是由 Cursor 自动拉起的，WebSocket 监听只是它顺带做的事。

## 2. 总体架构

```mermaid
flowchart LR
    C[Cursor] -- "stdio (MCP JSON-RPC)" --> P[Node 进程 #1<br/>primary]
    C2[Cursor 另一窗口] -- stdio --> R[Node 进程 #2<br/>relay]
    R -- "ws://127.0.0.1:8765/relay" --> P
    E[Edge 扩展<br/>background service worker] -- "ws://127.0.0.1:8765" --> P
    E -- "chrome.tabs.sendMessage" --> CS[content.js<br/>隔离世界]
    E -- "scripting.executeScript<br/>world: MAIN" --> PH[page-hook.js<br/>页面主世界]
```

数据流（以 `get_current_page_text` 为例）：

1. Cursor 通过 stdio 调用 MCP 工具 `get_current_page_text`。
2. Node 进程把它转成 WebSocket 请求 `{id, method: "page_text", params}` 发给扩展。
3. 扩展 background 找到目标标签页，向其 `content.js` 发消息取 `innerText`。
4. 结果以 `{id, result}` 原路返回，Node 进程包装成 MCP 工具结果交给 Cursor。

请求是**拉取式**的：只有 Cursor 调用工具时才读取页面，扩展不会主动上传任何内容。

## 3. 目录结构

```
browser-mcp-connector/
├─ extension/
│  ├─ manifest.json     MV3 清单
│  ├─ background.js     service worker：WS 客户端、请求分发、标签页解析
│  ├─ content.js        隔离世界：抽取文本/DOM、选中元素、元素拾取器
│  ├─ page-hook.js      主世界：记录 console / 错误 / fetch / XHR
│  ├─ popup.html/js     状态、开关、地址设置、"Pick element"
│  └─ icons/            占位图标
├─ server/
│  ├─ src/index.mjs     MCP Server：注册工具、stdio 传输
│  ├─ src/bridge.mjs    WebSocket 桥：primary / relay 两种角色
│  ├─ src/cli.mjs       命令行入口，复用同一个桥接
│  ├─ test/smoke.mjs    端到端冒烟测试
│  └─ test/cli.mjs      CLI 测试
├─ scripts/gen-icons.mjs  生成占位 PNG 图标（零依赖）
└─ .cursor/mcp.json       Cursor 的 MCP 配置
```

## 4. 服务端实现

### 4.1 MCP Server（`server/src/index.mjs`）

使用官方 `@modelcontextprotocol/sdk` 的 `McpServer` + `StdioServerTransport`，参数校验用 `zod`。

- **stdout 被 MCP 协议独占**，所有日志必须写到 stderr（`console.error`），否则会破坏 JSON-RPC 流。
- 每个工具是一个薄封装：把参数原样转发给桥，由 `tool(method, transform)` 统一处理：
  - 成功：默认把结果 `JSON.stringify` 成文本；截图工具通过 `transform` 返回 `image` 内容块（base64 + mimeType）。
  - 失败：返回 `{isError: true, content: [text]}`，让模型看到可读的错误（例如“扩展未连接”），而不是让工具调用直接异常。
- 退出处理：监听 `SIGINT`/`SIGTERM`/`stdin close`，Cursor 关掉子进程时及时释放端口。

工具与扩展方法的映射：

| MCP 工具 | 扩展方法 | 实现位置 |
| --- | --- | --- |
| `list_tabs` | `list_tabs` | background `chrome.tabs.query` |
| `get_current_page_text` | `page_text` | content.js |
| `get_page_dom` | `page_dom` | content.js |
| `query_selector` | `query_selector` | content.js |
| `get_selected_element` | `selected_element` | content.js |
| `get_console_logs` | `console_logs` | background → 主世界读 `window.__BMC__` |
| `get_network_requests` | `network_requests` | background → 主世界读 `window.__BMC__` + Resource Timing |
| `take_screenshot` | `screenshot` | background `chrome.tabs.captureVisibleTab` |

### 4.2 桥（`server/src/bridge.mjs`）

#### 角色：primary 与 relay

Cursor 可能同时开多个窗口，每个窗口都会拉起一个 MCP 进程，但端口只能被一个进程监听。解决方式：

1. 启动时尝试监听 `127.0.0.1:8765`。成功 → **primary**，扩展连它。
2. 若报 `EADDRINUSE` → 作为 **relay**，连接 primary 的 `ws://127.0.0.1:8765/relay`，工具调用经 primary 转发给扩展。
3. relay 的连接断开（primary 退出）→ 随机延迟 0.5~1s 后重新尝试监听，即自动接管端口，避免多个 relay 同时抢占。

同一个端口、同一个 WebSocketServer（`noServer` 模式），按 URL 路径区分：`/` 是扩展，`/relay` 是其他 MCP 进程。

#### 请求/响应关联

- 每个请求带自增 `id`，`pending` 表保存 `resolve/reject/timer`。
- 默认 20 秒超时，超时会 reject 并清理。
- relay 断线时，把所有挂起请求立刻 reject，避免调用方一直等。
- 有多个扩展连接（例如多个 Edge profile）时，选**最近连接**且处于 OPEN 状态的那个。

#### 安全

本机 WebSocket 端口对任意网页都是可达的（网页 JS 可以 `new WebSocket("ws://127.0.0.1:8765")`）。如果不加防护，恶意网页可以假冒扩展，或把自己注册成 relay 来读数据。防护措施：

- 只绑定 `127.0.0.1`。
- 在 `upgrade` 阶段检查 `Origin`：浏览器里由网页发起的 WebSocket 一定带 `http(s)://` Origin，且网页无法伪造该头，直接 403。扩展带的是 `chrome-extension://…`，本机 Node 进程不带 Origin，二者放行。
- 普通 HTTP GET 只返回一行固定文本，不暴露任何数据。

> 这不是强认证：本机其他进程仍可以连接。若有更高要求，可在握手里加一个共享 token（环境变量 + 扩展设置）。

### 4.3 WebSocket 协议

全部是 JSON 文本帧。

| 方向 | 消息 | 说明 |
| --- | --- | --- |
| 扩展 → 服务 | `{type:"hello", client, version}` | 连接后的自我介绍 |
| 扩展 → 服务 | `{type:"ping"}` | 每 20 秒一次 |
| 服务 → 扩展 | `{type:"pong"}` | 对 ping 的回应 |
| 服务 → 扩展 | `{id, method, params}` | 请求 |
| 扩展 → 服务 | `{id, result}` 或 `{id, error}` | 响应 |
| relay → primary | `{id, method, params}` | 与上同，primary 再转给扩展 |
| primary → relay | `{id, result}` 或 `{id, error}` | 响应 |

心跳的作用见 5.1 的 service worker 保活。`maxPayload` 设为 64 MiB，足够容纳大截图和大 DOM。

## 5. 扩展实现

### 5.1 background（service worker）

#### 连接与保活

MV3 的 service worker 空闲约 30 秒会被杀掉，WebSocket 也随之断开。采用三层保活：

1. **心跳**：每 20 秒发 `ping`，服务端回 `pong`。Chrome 116+ 中，WebSocket 有收发活动会延长 service worker 生命周期（因此 manifest 里设置 `minimum_chrome_version: 116`）。
2. **断线重连**：`onclose` 后 3 秒重试。
3. **alarms 兜底**：`chrome.alarms` 每 30 秒触发一次 `connect()`。即使 worker 被杀，闹钟会把它唤醒并重连。

`connect()` 是幂等的：已有 OPEN/CONNECTING 的 socket 就直接返回。action 的角标在已连接时显示绿色 `ON`。

#### 设置

存在 `chrome.storage.local`：

- `enabled`（默认 true）：关闭后立即断开连接，也不会再重连——这是用户的总开关。
- `serverUrl`（默认 `ws://127.0.0.1:8765`）。popup 里限制只能填 `127.0.0.1` / `localhost`，防止把页面内容发到远程。

#### 解析“当前标签页”

`resolveTab(tabId)`：

- 传了 `tabId` 就直接用。
- 否则用 `chrome.windows.getLastFocused({windowTypes:['normal']})` 找最近聚焦的**普通**窗口，再取其活动标签页。限定 `normal` 是为了在焦点落在 DevTools、弹窗或扩展窗口上时，仍然能选到真正的浏览页面。

`resolveScriptableTab` 在此基础上检查 URL 必须是 `http/https/file/ftp`，否则返回明确的错误（`edge://`、商店页等无法被扩展注入脚本）。

#### 与页面通信

- 取文本/DOM/选区：`chrome.tabs.sendMessage(tabId, {target:'bmc-content', method, params}, {frameId:0})`。
- 如果标签页是在扩展安装/重载**之前**打开的，没有 content script，`sendMessage` 会抛错；此时用 `chrome.scripting.executeScript({files:['content.js']})` 补注入后重试。`content.js` 里有 `window.__BMC_CONTENT__` 防重复注入。
- 读 console / network：直接 `executeScript({world:'MAIN', func})`，在页面主世界读 `window.__BMC__`（隔离世界的 content script 看不到主世界的变量，所以不能走 content.js）。

#### 截图

`chrome.tabs.captureVisibleTab` 只能截窗口中当前可见的标签页。如果指定的 `tabId` 不是活动标签页，会先把它激活。默认 JPEG（质量 70）以控制体积，返回去掉 `data:` 前缀的 base64。

### 5.2 page-hook.js（主世界，`document_start`）

manifest 里用 `"world": "MAIN"` 的 content script（Chrome 111+）在页面脚本之前注入，这样能抓到页面早期的日志和请求。

- 在 `window.__BMC__` 上定义不可枚举属性，存放环形缓冲：console 最多 500 条，network 最多 300 条。
- **console**：包装 `log/info/warn/error/debug`，参数用 `safeString` 序列化（处理 Error、循环引用、函数、DOM 节点、BigInt，单条上限 2000 字符），然后**照常调用原函数**，不影响页面行为。
- **错误**：监听 `window.error` 和 `unhandledrejection`，记录消息、位置和堆栈。
- **fetch**：包装 `window.fetch`，记录方法、URL、状态、是否成功、耗时，失败记录错误；返回值和异常保持原样。
- **XHR**：包装 `open/send`，在 `load/error/abort/timeout` 事件时记录。
- 除此之外，`get_network_requests` 还会读取 `performance.getEntriesByType('resource')`，补充 script/img/css 等非 fetch/XHR 资源的 URL、耗时和大小。

局限：只能记录 hook 安装之后的请求；拿不到请求/响应头和 body（这需要 `debugger` 或 `webRequest` 权限，权限成本更高，暂不采用）。

### 5.3 content.js（隔离世界）

#### 文本与 DOM

- `page_text`：取 `document.body.innerText`（或指定 selector 的元素），按 `maxChars`（默认 50000）截断，并返回 `truncated`、`totalLength`，让模型知道是否被截断。
- `page_dom`：对目标元素 `cloneNode(true)` 后清洗再取 `outerHTML`（默认上限 100000 字符）。清洗包括：删除 `script/style/noscript/template/link[rel=stylesheet]`、删除注释节点、把超过 300 字符的属性值（如 `data:` URI）截断。清洗发生在克隆上，不会改动真实页面。

#### 元素描述

`describeElement` 输出：标签、id、class、属性、文本、清洗后的 HTML、位置尺寸，以及一组常用的 computed style（display、position、color、字体、盒模型等）。`password` 类型输入的 value 不会输出。

`cssPath` 生成唯一选择器：若元素有页面内唯一的 id 就以 `#id` 结束；否则逐级用 `tag:nth-of-type(n)` 向上拼。这个选择器可以直接回传给 `get_page_dom` / `query_selector` 做后续精确查询。

#### “选中元素”

“选中”在浏览器里没有单一含义，因此同时支持三种来源，由 `selected_element` 一并返回：

1. **选中的文字**：`window.getSelection()` 的文本、HTML 片段，以及公共祖先元素的描述。
2. **拾取器**：popup 的 “Pick element” 按钮触发 `start_pick`。页面上出现蓝色高亮框，鼠标移动时跟随元素，点击选中（捕获阶段 `preventDefault` + `stopImmediatePropagation`，避免触发页面自身的点击），Esc 取消。
3. **右键菜单**：content.js 在捕获阶段记录 `contextmenu` 的目标元素；背景页的右键菜单项 “Cursor MCP: pick this element” 触发后，把它设为选中元素。

选中元素保存在 content script 的变量里；若元素已从 DOM 移除（`isConnected` 为 false）则视为未选。选中后页面顶部弹出 2 秒的 toast 提示。

> 没有使用 DevTools 的 `$0`：扩展无法直接读到 Elements 面板的当前选中元素，需要 devtools 页面才行，复杂度较高，所以用拾取器代替。

### 5.4 popup

- 显示连接状态（绿/黄/灰点）、总开关、桥接地址输入、Pick element、Reconnect 按钮。
- 与 background 通过 `runtime.sendMessage({target:'bmc-background', type})` 通信，消息类型：`status`、`settings`、`reconnect`、`pick`。
- popup 每 1.5 秒轮询一次状态；弹窗会唤醒休眠中的 service worker。

### 5.5 权限说明

| 权限 | 用途 |
| --- | --- |
| `host_permissions: <all_urls>` | 在 Cursor 随时调用时，无需用户先点图标就能读取任意标签页 |
| `tabs` | 读取标签页的 URL、标题，列出标签页 |
| `scripting` | 补注入 content.js、在主世界读取缓冲、截图 |
| `storage` | 保存开关和桥接地址 |
| `alarms` | service worker 重连兜底 |
| `contextMenus` | 右键“选取元素” |

如果要换成更保守的权限模型：改用 `activeTab`（仅用户点击图标的那个标签页可读），代价是 Cursor 不能在用户没点图标时自行读取。

## 6. 踩过的坑

1. **`npm install` 卡住**：公司网络做了 TLS 拦截，Node 不信任其根证书，报 `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`，npm 反复重试看起来像“很慢”。浏览器和 PowerShell 能访问是因为用的是系统证书库。解决：`NODE_USE_SYSTEM_CA=1`（Node ≥ 23 / 22.15+ 支持），不需要关闭 TLS 校验，也不需要换源或代理。
2. **stdout 污染**：任何 `console.log` 都会破坏 MCP 的 stdio 流，所以统一用 `console.error`。
3. **多窗口端口冲突**：见 4.2，用 primary/relay 解决。
4. **MV3 service worker 被回收**：见 5.1，心跳 + 重连 + alarms。
5. **隔离世界与主世界**：content script 默认在隔离世界，读不到页面 JS 设置的变量；console/fetch hook 必须跑在主世界，并用 `executeScript({world:'MAIN'})` 读取。
6. **页面是扩展安装前打开的**：content script 缺失，需补注入；page-hook 则无法补救历史记录，只能刷新页面。

## 7. 测试

`server/test/smoke.mjs`（`npm test`）用 MCP SDK 的 `Client` + `StdioClientTransport` 启动真实服务进程，并用 `ws` 模拟扩展，覆盖：

- 工具列表包含全部 8 个工具；
- 扩展未连接时，工具返回 `isError` 和友好提示；
- 带 `https://` Origin 的连接被拒绝；
- primary 直接调用成功；
- 第二个进程作为 relay 经 primary 调用成功；
- 截图返回 `image` 内容块；
- 扩展返回的错误能传播到 MCP 结果；
- primary 退出后，relay 接管端口，新的扩展连接可继续使用。

`server/test/cli.mjs` 覆盖 CLI 独占端口、无扩展时报错、通过已有桥接转发三种情况。

测试用端口 18765–18768，避免占用正在使用的 8765。

扩展侧目前只做了语法检查，需要在 Edge 中手动验证：

1. 加载扩展，图标出现 `ON`。
2. 打开一个普通网页，在 Cursor 里调用 `get_current_page_text`。
3. 在页面执行 `console.error('x')`、`fetch('/')`，再调用 `get_console_logs`、`get_network_requests`。
4. 用 Pick element 选中一个元素，调用 `get_selected_element`。
5. 在 popup 关闭开关，确认调用返回“扩展未连接”。

## 8. 后续可改进

- 握手增加共享 token，防止本机其他进程接入。
- 用 `chrome.debugger` 获取完整网络请求（头、body）和更准确的 console（包括 `console.table`、跨 frame）。
- 支持 iframe 与 Shadow DOM 的内容抽取。
- 增加“点击/输入/导航”等操作类工具（需要谨慎处理权限与确认）。
- 打包成 npm 包（`npx browser-mcp-connector`），避免在 `mcp.json` 里写本机绝对路径。
- 替换占位图标，补充隐私政策后上架 Edge 商店。
