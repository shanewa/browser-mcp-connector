# Browser MCP Connector

**English** | [简体中文](README.zh-CN.md)

Expose the content of your current Microsoft Edge tab to Cursor as MCP tools: page text, DOM, selected elements, console logs, network requests and screenshots.

```
Cursor ──stdio (MCP)──> Node bridge ──WebSocket (127.0.0.1:8765)──> Edge extension (MV3) ──> current page
```

An MV3 extension cannot run a stdio MCP server by itself. So Cursor launches a local Node process (the MCP server over stdio), and that process also listens on `ws://127.0.0.1:8765`. The Edge extension's background worker connects to it and fetches the current tab on demand.

> **Requires the local bridge server.** The extension only works while the Node server is running. Cursor starts it automatically when the MCP server is enabled. The server only listens on `127.0.0.1` and is not reachable from other machines.

## Contents

- `extension/`: the Edge / Chromium MV3 extension (no build step; load it unpacked)
- `server/`: MCP stdio server + WebSocket bridge (Node ≥ 18)
- `.cursor/mcp.json`: the Cursor MCP configuration for this repository
- `docs/implementation.md`: how it is built ([中文](docs/implementation.zh-CN.md))

## Setup

1. Install the server dependencies

   ```powershell
   cd server
   npm install
   ```

   > If you get `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` (for example behind a corporate TLS proxy), use the system certificate store: `$env:NODE_USE_SYSTEM_CA=1; npm install`

2. Load the extension: open `edge://extensions`, turn on **Developer mode**, click **Load unpacked** and select the `extension/` folder.
   The icon shows an **ON** badge once it is connected to the bridge.

3. Configure Cursor: this repository already contains `.cursor/mcp.json`. To use the connector from other projects, add the following to `~/.cursor/mcp.json` (use your real path):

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

   Cursor starts the process when it is needed, so you do not run `node` yourself. In Cursor Settings → MCP you should see `browser` with 8 tools.

## WSL2

WSL2 is supported. Edge always runs on Windows, and the extension connects to `127.0.0.1:8765` on Windows. What differs is **which side runs the MCP server**, and that depends on how Cursor is connected:

- **Cursor runs on Windows (default)**: no WSL needed. Follow the steps above.
- **Cursor opens a project in WSL via Remote - WSL**: the MCP server runs in WSL with the WSL Node. Follow the steps below.

### Setup in WSL

1. Install Node 18 or newer in WSL and check that `node -v` works.
2. Install the dependencies inside the repository in WSL. Do not reuse the `node_modules` from Windows; dependencies should be installed on the system that runs them:

   ```bash
   cd ~/browser-mcp-connector/server
   npm install
   ```

   If you get `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, set `NODE_USE_SYSTEM_CA=1` and install again.
3. When you open the repository with Remote - WSL, the bundled `.cursor/mcp.json` starts the server with the WSL `node` automatically. If you use the global `~/.cursor/mcp.json` instead, the path in `args` must be a WSL path, for example `/home/<user>/browser-mcp-connector/server/src/index.mjs`.
4. The Edge extension stays on Windows and needs **no changes**. Keep the bridge URL at `ws://127.0.0.1:8765`.

### Networking

WSL2's default NAT mode forwards ports that WSL listens on at `127.0.0.1` to Windows `localhost`, so Edge can reach the server running in WSL. This relies on `localhostForwarding=true` in `%USERPROFILE%\.wslconfig` (on by default). If the connection fails, check the following in order:

- The `browser` server shows as running in Cursor's MCP panel.
- In Windows PowerShell, `Test-NetConnection 127.0.0.1 -Port 8765` reports `TcpTestSucceeded : True`.
- `.wslconfig` does not set `localhostForwarding=false`. If it does, remove that line or set it to `true`, then run `wsl --shutdown` in PowerShell and reopen Cursor. With `networkingMode=mirrored`, `127.0.0.1` is shared as well, and that works too.

> The server binds only to `127.0.0.1`, and the extension popup only accepts `127.0.0.1` / `localhost`. Do not try to work around forwarding problems by switching to the WSL IP address.

### Verification

Tested on Windows 11, WSL 2.6, Ubuntu 24.04 and Node 24:

- The server smoke test (`npm test`) passes inside WSL.
- A tool call issued by the MCP server in WSL round-trips through a Windows-side process that simulates the extension and connects to `127.0.0.1:8765`.

The full combination of Edge + Remote-WSL Cursor has not been tested end to end. On first use, follow the manual steps in section 7 of [the implementation doc](docs/implementation.md).

## Command-line usage (without MCP)

`server/src/cli.mjs` uses the same bridge and reads the current Edge tab from the terminal. Cursor's agent can run terminal commands, so it can also fetch page content this way.

```powershell
cd server
node src/cli.mjs text                     # visible text of the current tab
node src/cli.mjs text --selector "main" --max 20000
node src/cli.mjs dom --selector "#app"    # HTML fragment
node src/cli.mjs query "button.primary" --html
node src/cli.mjs selected                 # selected text / picked element
node src/cli.mjs console --level error
node src/cli.mjs network --failed
node src/cli.mjs screenshot --out shot.jpg
node src/cli.mjs tabs
node src/cli.mjs help                     # full options
```

- The Cursor MCP server does not need to be running. If the port is free, the CLI becomes the bridge itself and waits for the extension to connect (up to 15 seconds; adjust with the `BMC_CLI_WAIT_MS` environment variable). If the MCP server is already running, the CLI relays through it.
- Results go to stdout. Errors go to stderr and the process exits with a non-zero code.
- `text` and `dom` print plain text / HTML. Other commands print JSON. Use `--tab <id>` to target a specific tab.

## Tools

| Tool | Description |
| --- | --- |
| `list_tabs` | List all tabs |
| `get_current_page_text` | Visible text of the current page (optional `selector`, `maxChars`) |
| `get_page_dom` | HTML of the current page (scripts, styles and comments removed; optional `selector`) |
| `query_selector` | Find elements by CSS selector; returns text, attributes, position and a unique selector |
| `get_selected_element` | Text the user selected, plus the element picked with "Pick element" (HTML, styles, position) |
| `get_console_logs` | Console output and uncaught errors since the page loaded |
| `get_network_requests` | fetch/XHR records (status, duration) plus Resource Timing entries |
| `take_screenshot` | Screenshot of the visible area of a tab |

Every tool accepts a `tabId`. By default it uses the active tab of the most recently focused Edge window.

### Picking an element

- Click the extension icon → **Pick element**, then click the target element on the page (Esc cancels).
- Or right-click on the page → **Cursor MCP: pick this element**.

Then ask Cursor to call `get_selected_element`.

## Design notes

- **Multiple Cursor windows**: the first MCP process takes the port. Later processes automatically become relays that forward through it. If the primary exits, a relay takes over the port.
- **Security**: only listens on `127.0.0.1`. Rejects WebSocket connections that carry an `http(s)://` Origin, which prevents web pages from connecting to the bridge. The popup toggle can disable access at any time. The extension only allows local bridge addresses.
- **Console / network** are recorded by `page-hook.js`, which is injected into the page's MAIN world at `document_start`. Tabs that were already open before installing or reloading the extension need a refresh before they start recording.
- **Limitations**: browser-internal pages such as `edge://` and the extension store cannot be read. Only the top frame is read, so iframe content is not included. HTML inside Shadow DOM is not serialized.
- To change the port, set the `BROWSER_MCP_PORT` environment variable and enter the same address in the extension popup.

## Notes for publishing to the Edge Add-ons store

- The listing must state that the extension depends on a local bridge server (Node) and only works on the same machine.
- Permissions: `<all_urls>` (to read any tab on demand), `tabs`, `scripting`, `storage`, `alarms`, `contextMenus`. Explain them in the privacy statement. Data is only sent to `127.0.0.1` and is never uploaded to a remote server.
- The icons generated by `scripts/gen-icons.mjs` are placeholders. Replace them before publishing.

## Testing

```powershell
cd server
npm test   # starts two MCP processes plus a simulated extension; checks tool calls, relay, Origin rejection, port takeover, and the CLI
```
