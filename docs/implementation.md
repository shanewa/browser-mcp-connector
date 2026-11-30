# Implementation Notes

**English** | [简体中文](implementation.zh-CN.md)

This document explains the design decisions, the implementation of each module, the wire protocol, the problems we ran into, and how it is tested. For usage, see the root [README](../README.md).

## 1. Goals and constraints

**Goal**: let Cursor read the web page the user has open in Edge (text, DOM, selected element, console, network requests, screenshots).

**Core constraints**:

- Cursor's main MCP transport is `stdio` (Cursor launches the server as a child process), or HTTP/SSE.
- An MV3 extension cannot listen on a port, and it cannot run as a stdio child process, so the extension cannot be an MCP server itself.
- Therefore a local relay process is needed: it speaks MCP to Cursor and WebSocket to the extension.

**Design choice**: WebSocket, not Native Messaging.

| | WebSocket (chosen) | Native Messaging |
| --- | --- | --- |
| Setup | No host manifest or registry entry needed | Windows needs a registry key and a host manifest, bound to the extension ID |
| Debugging | A plain ws client can simulate the extension | Harder to debug |
| Connection direction | The extension connects to the local service | The browser launches the local program |
| Drawback | The local service must already be running; the local port needs protection against abuse | — |

The drawback "the service must already be running" goes away in this project. The MCP process is launched by Cursor automatically, and the WebSocket listener is just something it does as well.

## 2. Architecture

```mermaid
flowchart LR
    C[Cursor] -- "stdio (MCP JSON-RPC)" --> P[Node process #1<br/>primary]
    C2[Cursor, other window] -- stdio --> R[Node process #2<br/>relay]
    R -- "ws://127.0.0.1:8765/relay" --> P
    E[Edge extension<br/>background service worker] -- "ws://127.0.0.1:8765" --> P
    E -- "chrome.tabs.sendMessage" --> CS[content.js<br/>isolated world]
    E -- "scripting.executeScript<br/>world: MAIN" --> PH[page-hook.js<br/>page main world]
```

Data flow (using `get_current_page_text` as the example):

1. Cursor calls the MCP tool `get_current_page_text` over stdio.
2. The Node process turns this into a WebSocket request `{id, method: "page_text", params}` and sends it to the extension.
3. The extension's background worker finds the target tab and asks its `content.js` for `innerText`.
4. The result returns as `{id, result}` along the same path. The Node process wraps it as an MCP tool result and gives it to Cursor.

Requests are **pull-based**. The page is only read when Cursor calls a tool. The extension never uploads anything on its own.

## 3. Directory layout

```
browser-mcp-connector/
├─ extension/
│  ├─ manifest.json     MV3 manifest
│  ├─ background.js     service worker: WS client, request dispatch, tab resolution
│  ├─ content.js        isolated world: extract text/DOM, selection, element picker
│  ├─ page-hook.js      main world: record console / errors / fetch / XHR
│  ├─ popup.html/js     status, toggle, address setting, "Pick element"
│  └─ icons/            placeholder icons
├─ server/
│  ├─ src/index.mjs     MCP server: registers tools, stdio transport
│  ├─ src/bridge.mjs    WebSocket bridge: primary / relay roles
│  ├─ src/cli.mjs       command-line access through the same bridge
│  └─ test/smoke.mjs    end-to-end smoke test
├─ scripts/gen-icons.mjs  generates placeholder PNG icons (no dependencies)
└─ .cursor/mcp.json       Cursor MCP configuration
```

## 4. Server implementation

### 4.1 MCP server (`server/src/index.mjs`)

Built on the official `@modelcontextprotocol/sdk` `McpServer` and `StdioServerTransport`. Parameter validation uses `zod`.

- **stdout belongs to the MCP protocol.** All logs must go to stderr (`console.error`); anything else breaks the JSON-RPC stream.
- Each tool is a thin wrapper that forwards its arguments to the bridge. `tool(method, transform)` handles this for all tools:
  - Success: the result is serialized with `JSON.stringify` as text by default. The screenshot tool uses `transform` to return an `image` content block (base64 + mimeType).
  - Failure: returns `{isError: true, content: [text]}`, so the model sees a readable error (for example, "extension not connected") instead of the tool call throwing.
- Shutdown: listens for `SIGINT`, `SIGTERM` and stdin close, so the port is released promptly when Cursor closes the child process.

Mapping between tools and extension methods:

| MCP tool | Extension method | Implemented in |
| --- | --- | --- |
| `list_tabs` | `list_tabs` | background, `chrome.tabs.query` |
| `get_current_page_text` | `page_text` | content.js |
| `get_page_dom` | `page_dom` | content.js |
| `query_selector` | `query_selector` | content.js |
| `get_selected_element` | `selected_element` | content.js |
| `get_console_logs` | `console_logs` | background → reads `window.__BMC__` in the main world |
| `get_network_requests` | `network_requests` | background → reads `window.__BMC__` in the main world + Resource Timing |
| `take_screenshot` | `screenshot` | background, `chrome.tabs.captureVisibleTab` |

### 4.2 Bridge (`server/src/bridge.mjs`)

#### Roles: primary and relay

Cursor may open several windows, and each one starts its own MCP process. Only one process can listen on the port. The solution:

1. At startup, try to listen on `127.0.0.1:8765`. On success the process is the **primary**, and the extension connects to it.
2. If listening fails with `EADDRINUSE`, the process becomes a **relay**. It connects to the primary at `ws://127.0.0.1:8765/relay`, and tool calls are forwarded through the primary to the extension.
3. When the relay's connection drops (the primary exited), it waits a random 0.5–1 s and tries to listen again. That takes over the port. The random delay stops several relays from racing for it.

The same port and the same WebSocketServer (in `noServer` mode) serve both roles, distinguished by URL path: `/` is the extension, `/relay` is another MCP process.

#### Request/response matching

- Each request carries an auto-incrementing `id`. The `pending` map holds `resolve`, `reject` and `timer`.
- The default timeout is 20 seconds. On timeout the request is rejected and cleaned up.
- When a relay disconnects, all pending requests are rejected immediately, so callers do not wait forever.
- If several extensions are connected (for example, several Edge profiles), the most recently connected one in the OPEN state is used.

#### Security

The local WebSocket port is reachable from any web page (page JavaScript can call `new WebSocket("ws://127.0.0.1:8765")`). Without protection, a malicious page could impersonate the extension, or register itself as a relay and read data. Protections:

- Bind only to `127.0.0.1`.
- Check `Origin` during the `upgrade` handshake. A WebSocket opened by a web page always carries an `http(s)://` Origin, and the page cannot forge that header, so these connections get a 403. The extension sends `chrome-extension://…`, and a local Node process sends no Origin, so both are allowed.
- A plain HTTP GET returns a fixed line of text and exposes no data.

> This is not strong authentication. Other local processes can still connect. If you need more, add a shared token to the handshake (an environment variable plus an extension setting).

### 4.3 WebSocket protocol

Every message is a JSON text frame.

| Direction | Message | Meaning |
| --- | --- | --- |
| extension → server | `{type:"hello", client, version}` | Introduction after connecting |
| extension → server | `{type:"ping"}` | Every 20 seconds |
| server → extension | `{type:"pong"}` | Reply to ping |
| server → extension | `{id, method, params}` | Request |
| extension → server | `{id, result}` or `{id, error}` | Response |
| relay → primary | `{id, method, params}` | Same as above; the primary passes it on to the extension |
| primary → relay | `{id, result}` or `{id, error}` | Response |

The purpose of the heartbeat is explained in 5.1 (keeping the service worker alive). `maxPayload` is 64 MiB, which is enough for large screenshots and large DOM trees.

## 5. Extension implementation

### 5.1 Background (service worker)

#### Connection and keep-alive

An MV3 service worker is killed after about 30 seconds of inactivity, and its WebSocket goes with it. Three layers keep it alive:

1. **Heartbeat**: send `ping` every 20 seconds; the server replies with `pong`. In Chrome 116+, WebSocket send and receive activity extends the service worker's lifetime (this is why the manifest sets `minimum_chrome_version: 116`).
2. **Reconnect**: retry 3 seconds after `onclose`.
3. **Alarms as a fallback**: `chrome.alarms` calls `connect()` every 30 seconds. Even if the worker was killed, the alarm wakes it and reconnects.

`connect()` is idempotent: if a socket is already OPEN or CONNECTING, it returns immediately. The action badge shows a green `ON` while connected.

#### Settings

Stored in `chrome.storage.local`:

- `enabled` (default true): when turned off, the connection closes immediately and does not reconnect. This is the user's master switch.
- `serverUrl` (default `ws://127.0.0.1:8765`). The popup only accepts `127.0.0.1` / `localhost`, so page content cannot be sent to a remote host.

#### Resolving the "current tab"

`resolveTab(tabId)`:

- If a `tabId` is given, use it directly.
- Otherwise use `chrome.windows.getLastFocused({windowTypes:['normal']})` to find the most recently focused **normal** window, then take its active tab. Limiting to `normal` means that when focus is on DevTools, a popup or an extension window, the tool still selects the actual browsing page.

`resolveScriptableTab` adds a check that the URL is `http`, `https`, `file` or `ftp`. Otherwise it returns a clear error (`edge://`, the store page, and similar pages cannot have scripts injected).

#### Talking to the page

- Text, DOM and selection: `chrome.tabs.sendMessage(tabId, {target:'bmc-content', method, params}, {frameId:0})`.
- If a tab was opened **before** the extension was installed or reloaded, it has no content script, and `sendMessage` throws. In that case, inject with `chrome.scripting.executeScript({files:['content.js']})` and retry. `content.js` checks `window.__BMC_CONTENT__` to avoid double injection.
- Console and network: call `executeScript({world:'MAIN', func})` directly to read `window.__BMC__` in the page's main world. The isolated-world content script cannot see variables set by page JavaScript, which is why these calls do not go through content.js.

#### Screenshots

`chrome.tabs.captureVisibleTab` can only capture the tab that is currently visible in its window. If the requested `tabId` is not the active tab, it is activated first. The default is JPEG at quality 70 to keep the size down. The `data:` prefix is removed and base64 is returned.

### 5.2 page-hook.js (main world, `document_start`)

A content script declared with `"world": "MAIN"` (Chrome 111+) in the manifest is injected before page scripts run, so it can capture early logs and requests.

- It defines a non-enumerable property `window.__BMC__` that holds ring buffers: up to 500 console entries and 300 network entries.
- **Console**: wraps `log`, `info`, `warn`, `error` and `debug`. Arguments are serialized with `safeString`, which handles Error objects, circular references, functions, DOM nodes and BigInt, and limits each entry to 2000 characters. It then **calls the original function as usual**, so page behaviour is unchanged.
- **Errors**: listens for `window.error` and `unhandledrejection`, and records the message, location and stack.
- **fetch**: wraps `window.fetch` and records the method, URL, status, success flag and duration. Failures are recorded with the error. Return values and exceptions pass through unchanged.
- **XHR**: wraps `open` and `send`, and records on `load`, `error`, `abort` and `timeout` events.
- In addition, `get_network_requests` reads `performance.getEntriesByType('resource')` to add URL, duration and size for resources that are not fetch/XHR, such as script, img and css.

Limitations: only requests made after the hook was installed are recorded. Request and response headers and bodies are not available. Getting them would require the `debugger` or `webRequest` permission, which is a much bigger permission cost, so it was not adopted.

### 5.3 content.js (isolated world)

#### Text and DOM

- `page_text`: reads `document.body.innerText` (or the element matched by `selector`), truncates to `maxChars` (default 50000), and returns `truncated` and `totalLength` so the model knows whether anything was cut.
- `page_dom`: clones the target element, sanitizes the clone, then reads `outerHTML` (default limit 100000 characters). Sanitizing removes `script`, `style`, `noscript`, `template` and `link[rel=stylesheet]`, removes comment nodes, and truncates attribute values longer than 300 characters (such as `data:` URIs). Sanitizing happens on the clone, so the real page is not modified.

#### Element descriptions

`describeElement` returns the tag, id, classes, attributes, text, sanitized HTML, position and size, and a set of common computed styles (display, position, color, font, box model and so on). The value of a `password` input is never returned.

`cssPath` builds a unique selector. If the element has an id that is unique on the page, it ends with `#id`. Otherwise it walks up the tree, adding `tag:nth-of-type(n)` at each level. The selector can be passed straight back to `get_page_dom` or `query_selector` for a precise follow-up query.

#### "Selected element"

"Selected" has no single meaning in a browser, so three sources are supported, all returned together by `selected_element`:

1. **Selected text**: the text and HTML fragment from `window.getSelection()`, plus a description of the common ancestor element.
2. **Picker**: the "Pick element" button in the popup triggers `start_pick`. A blue highlight box appears on the page and follows the mouse. Clicking selects the element. The handler runs in the capture phase with `preventDefault` and `stopImmediatePropagation`, so the page's own click handlers do not fire. Esc cancels.
3. **Context menu**: content.js records the `contextmenu` target in the capture phase. When the background context-menu item "Cursor MCP: pick this element" is clicked, that element becomes the selection.

The selected element is kept in a variable in the content script. If the element has been removed from the DOM (`isConnected` is false), it is treated as not selected. After a selection, a toast appears at the top of the page for 2 seconds.

> DevTools' `$0` is not used. Extensions cannot read the current selection in the Elements panel directly; that would need a devtools page, which is more complex. The picker is used instead.

### 5.4 Popup

- Shows the connection status (green, yellow or grey dot), the master switch, the bridge address field, and the Pick element and Reconnect buttons.
- Talks to the background with `runtime.sendMessage({target:'bmc-background', type})`. Message types: `status`, `settings`, `reconnect`, `pick`.
- Polls the status every 1.5 seconds. Opening the popup also wakes a sleeping service worker.

### 5.5 Permissions

| Permission | Purpose |
| --- | --- |
| `host_permissions: <all_urls>` | Lets Cursor read any tab at any time without the user clicking the icon first |
| `tabs` | Read tab URLs and titles, and list tabs |
| `scripting` | Inject content.js on demand, read the buffers in the main world, take screenshots |
| `storage` | Save the switch and the bridge address |
| `alarms` | Fallback reconnect for the service worker |
| `contextMenus` | The right-click "pick element" item |

If you want a more conservative permission model, `activeTab` allows reading only the tab the user clicked the icon on. The trade-off is that Cursor can no longer read tabs on its own without the user clicking the icon.

## 6. Pitfalls

1. **`npm install` hangs**: the corporate network intercepts TLS, and Node does not trust its root certificate. npm then fails with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` and keeps retrying, which looks like slowness. The browser and PowerShell work because they use the system certificate store. Fix: `NODE_USE_SYSTEM_CA=1` (supported in Node ≥ 23 and 22.15+). It does not require disabling TLS verification, and it does not require changing the npm registry or using a proxy.
2. **stdout pollution**: any `console.log` breaks the MCP stdio stream, so everything uses `console.error`.
3. **Port conflict across windows**: see 4.2. Solved with primary and relay.
4. **MV3 service worker gets reclaimed**: see 5.1. Heartbeat, reconnect and alarms.
5. **Isolated world vs main world**: content scripts run in the isolated world by default and cannot read variables set by page JavaScript. The console and fetch hooks must run in the main world and are read with `executeScript({world:'MAIN'})`.
6. **Pages opened before the extension was installed**: the content script is missing, so it must be injected on demand. page-hook cannot recover history for those pages, so the page has to be refreshed.

## 7. Testing

`server/test/smoke.mjs` (`npm test`) starts the real server process with the MCP SDK's `Client` and `StdioClientTransport`, and simulates the extension with `ws`. It covers:

- the tool list includes all 8 tools;
- when the extension is not connected, tools return `isError` with a helpful message;
- a connection with an `https://` Origin is rejected;
- a direct call through the primary succeeds;
- a call through a second process acting as a relay succeeds;
- a screenshot returns an `image` content block;
- an error returned by the extension propagates to the MCP result;
- after the primary exits, the relay takes over the port, and a new extension connection keeps working.

`server/test/cli.mjs` covers the CLI as the bridge owner, the no-extension error, and relay mode.

The tests use ports 18765–18768 to avoid clashing with the live 8765.

The extension has only been syntax-checked so far. It must be verified by hand in Edge:

1. Load the extension, and the icon shows `ON`.
2. Open a normal web page and call `get_current_page_text` from Cursor.
3. Run `console.error('x')` and `fetch('/')` on the page, then call `get_console_logs` and `get_network_requests`.
4. Select an element with Pick element, then call `get_selected_element`.
5. Turn off the switch in the popup and confirm the call returns "extension not connected".

## 8. Possible improvements

- Add a shared token to the handshake to keep other local processes out.
- Use `chrome.debugger` to get full network requests (headers and bodies) and more accurate console output (including `console.table` and cross-frame messages).
- Extract content from iframes and Shadow DOM.
- Add action tools such as click, type and navigate (these need careful handling of permissions and confirmation).
- Package as an npm package (`npx browser-mcp-connector`), so `mcp.json` does not have to contain an absolute local path.
- Replace the placeholder icons, add a privacy policy, then publish to the Edge Add-ons store.
