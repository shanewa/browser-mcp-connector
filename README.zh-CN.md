# Browser MCP Connector

[English](README.md) | **简体中文**

把 Edge 当前标签页的内容以 MCP 工具的形式暴露给 Cursor。

```
Cursor ──stdio(MCP)──> Node 桥接服务 ──WebSocket(127.0.0.1:8765)──> Edge 扩展 (MV3) ──> 当前网页
```

MV3 扩展无法直接运行 stdio MCP Server，所以由 Cursor 拉起本地 Node 进程（MCP stdio），
该进程同时在 `ws://127.0.0.1:8765` 监听，Edge 扩展的 background 主动连过来，按需抓取当前标签页。

## 目录

- `extension/` — Edge / Chromium MV3 扩展（无需构建，直接加载）
- `server/` — MCP stdio 服务 + WebSocket 桥接（Node ≥ 18）
- `.cursor/mcp.json` — 本仓库内 Cursor 的 MCP 配置

## 安装

1. 安装服务依赖

   ```powershell
   cd server
   npm install
   ```

   > 公司网络如遇 `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`，用系统证书即可：`$env:NODE_USE_SYSTEM_CA=1; npm install`

2. 加载扩展：打开 `edge://extensions` → 开启「开发人员模式」→「加载解压缩的扩展」→ 选择 `extension/` 目录。
   图标出现 **ON** 角标表示已连上桥接服务。

3. 配置 Cursor：本仓库已带 `.cursor/mcp.json`。在其他项目中使用，把下面内容加入 `~/.cursor/mcp.json`（路径换成实际路径）：

   ```json
   {
     "mcpServers": {
       "browser": {
         "command": "node",
         "args": ["C:/path/to/browser-mcp-connector/server/src/index.mjs"],
         "env": { "BROWSER_MCP_PORT": "8765" }
       }
     }
   }
   ```

   Cursor 会在需要时自动启动该进程（不需要手动 `node`）。在 Cursor 设置 → MCP 中应能看到 `browser` 及 8 个工具。

## WSL2 支持

支持。Edge 始终运行在 Windows 上，扩展连接的是 Windows 的 `127.0.0.1:8765`。区别只在于 **MCP 服务运行在哪一侧**，取决于 Cursor 的连接方式：

- **Cursor 在 Windows 本地运行（默认）**：无需 WSL，按上面的步骤操作即可。
- **Cursor 通过 Remote - WSL 打开 WSL 中的项目**：MCP 服务由 WSL 中的 Node 启动，按下面的步骤操作。

### 在 WSL 中设置

1. 在 WSL 中安装 Node 18 或更高版本，确认 `node -v` 可用。
2. 在 WSL 中的仓库目录下安装依赖（不要复用 Windows 侧的 `node_modules`，依赖应在运行它的系统里安装）：

   ```bash
   cd ~/browser-mcp-connector/server
   npm install
   ```

   如果遇到 `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`，同样设置 `NODE_USE_SYSTEM_CA=1` 后再安装。
3. 用 Remote - WSL 打开仓库时，仓库自带的 `.cursor/mcp.json` 会自动使用 WSL 中的 `node` 启动服务，无需修改。若使用全局配置 `~/.cursor/mcp.json`，`args` 中的路径要写 WSL 路径，例如 `/home/<用户名>/browser-mcp-connector/server/src/index.mjs`。
4. Edge 扩展仍然在 Windows 中加载，**无需任何修改**，桥接地址保持 `ws://127.0.0.1:8765`。

### 网络说明

WSL2 默认的 NAT 模式会把 WSL 中监听的 `127.0.0.1` 端口转发到 Windows 的 `localhost`，因此 Edge 可以直接连上 WSL 里的服务。这依赖 `%USERPROFILE%\.wslconfig` 中的 `localhostForwarding=true`（默认开启）。如果连接失败，依次检查：

- Cursor 的 MCP 面板中 `browser` 服务是否为运行状态；
- 在 Windows PowerShell 执行 `Test-NetConnection 127.0.0.1 -Port 8765`，应显示 `TcpTestSucceeded : True`；
- `.wslconfig` 中是否设置了 `localhostForwarding=false`。如果是，删除该项或改为 `true`，然后在 PowerShell 执行 `wsl --shutdown` 并重新打开 Cursor。使用 `networkingMode=mirrored` 时 `127.0.0.1` 也是共享的，同样可用。

> 注意：服务端只绑定 `127.0.0.1`，扩展弹窗也只允许填写 `127.0.0.1` / `localhost`，所以不能改用 WSL 的 IP 地址来绕过转发问题。

### 验证情况

在本机（Windows 11、WSL 2.6、Ubuntu 24.04、Node 24）验证过：

- WSL 中的服务端冒烟测试（`npm test`）全部通过；
- 由 WSL 中的 MCP 服务发起工具调用，Windows 侧进程模拟扩展连接 `127.0.0.1:8765` 并返回结果，往返正常。

尚未验证的是完整的 Edge + Remote-WSL Cursor 组合，首次使用时请按 [实现文档](docs/implementation.zh-CN.md) 第 7 节的手动步骤确认。

## 命令行用法（不走 MCP）

`server/src/cli.mjs` 复用同一个桥接，可以在终端直接读取当前 Edge 标签页。Cursor 的 Agent 能执行终端命令，因此它也可以用这种方式获取页面内容。

```powershell
cd server
node src/cli.mjs text                     # 当前页可见文本
node src/cli.mjs text --selector "main" --max 20000
node src/cli.mjs dom --selector "#app"    # HTML 片段
node src/cli.mjs query "button.primary" --html
node src/cli.mjs selected                 # 选中的文字 / 拾取的元素
node src/cli.mjs console --level error
node src/cli.mjs network --failed
node src/cli.mjs screenshot --out shot.jpg
node src/cli.mjs tabs
node src/cli.mjs help                     # 完整参数
```

- 不需要 Cursor 的 MCP 服务运行：如果端口空闲，CLI 自己充当桥接并等待扩展连接（最多 15 秒，可用环境变量 `BMC_CLI_WAIT_MS` 调整）；如果 MCP 服务已在运行，CLI 会通过它转发。
- 结果输出到 stdout，错误输出到 stderr 并以非 0 退出码结束。
- `text`、`dom` 输出纯文本/HTML，其余输出 JSON。`--tab <id>` 可指定标签页。

## 工具

| 工具 | 说明 |
| --- | --- |
| `list_tabs` | 列出所有标签页 |
| `get_current_page_text` | 当前页可见文本（可选 `selector`、`maxChars`） |
| `get_page_dom` | 当前页 HTML（去掉 script/style/注释；可选 `selector`） |
| `query_selector` | 按 CSS 选择器查元素，返回文本/属性/位置/唯一选择器 |
| `get_selected_element` | 用户选中的文字 + 通过「选取元素」选中的元素（HTML、样式、位置） |
| `get_console_logs` | 页面加载以来的 console 输出与未捕获异常 |
| `get_network_requests` | fetch/XHR 记录（状态、耗时）+ Resource Timing |
| `take_screenshot` | 当前可视区域截图 |

所有工具都可传 `tabId` 指定标签页，默认是最近聚焦的 Edge 窗口的活动标签页。

### 选取元素

- 点击扩展图标 →「Pick element」，在页面上点击目标元素（Esc 取消）
- 或在页面上右键 →「Cursor MCP: pick this element」

然后在 Cursor 里让它调用 `get_selected_element`。

## 设计说明

- **多个 Cursor 窗口**：第一个 MCP 进程占用端口，后续进程自动作为 relay 经由它转发；主进程退出后会自动接管端口。
- **安全**：只监听 `127.0.0.1`；拒绝带 `http(s)://` Origin 的 WebSocket（防止网页连本机桥接）；
  扩展弹窗里的开关可随时关闭访问；扩展只允许配置本机地址。
- **console / network** 由 `page-hook.js` 在页面 `document_start` 注入 MAIN world 记录，
  所以扩展安装/重载前已打开的标签页需要刷新后才有记录。
- **限制**：`edge://`、扩展商店页等浏览器内部页面无法读取；仅读取顶层 frame，不含 iframe 内容；
  Shadow DOM 内部 HTML 不会被序列化。
- 修改端口：设置环境变量 `BROWSER_MCP_PORT`，并在扩展弹窗里改成相同的地址。

## 上架 Edge 商店的注意事项

- 描述里需写明：依赖本机桥接服务（Node），仅本机使用。
- 权限：`<all_urls>`（按需读取任意标签页）、`tabs`、`scripting`、`storage`、`alarms`、`contextMenus`，需在隐私说明中解释；
  数据只发往 `127.0.0.1`，不上传到任何远程服务器。
- `scripts/gen-icons.mjs` 生成的是占位图标，上架前请替换。

## 测试

```powershell
cd server
npm test   # 起两个 MCP 进程 + 模拟扩展，验证工具调用、relay、Origin 拦截、端口接管
```
