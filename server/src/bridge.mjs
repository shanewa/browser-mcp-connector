import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

const log = (...args) => console.error('[bridge]', ...args);

/**
 * Bridge between MCP tool calls and the Edge extension.
 *
 * - The first MCP process to start owns the WebSocket port ("primary") and the
 *   extension connects to it.
 * - Any further MCP process (e.g. a second Cursor window) cannot bind the port,
 *   so it connects to the primary at /relay and forwards its calls through it.
 * - If the primary exits, a relay process takes over the port automatically.
 */
export class Bridge {
  constructor({ port = 8765, host = '127.0.0.1', timeoutMs = 20000 } = {}) {
    this.port = port;
    this.host = host;
    this.timeoutMs = timeoutMs;
    this.mode = 'starting'; // starting | primary | relay
    this.extensions = new Set(); // extension sockets (primary only)
    this.relay = null; // upstream socket (relay only)
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
  }

  start() {
    this.#tryListen();
  }

  stop() {
    this.closed = true;
    for (const socket of this.extensions) socket.terminate();
    this.server?.close();
    this.wss?.close();
    this.relay?.close();
  }

  get extensionConnected() {
    return this.mode === 'primary' ? this.extensions.size > 0 : undefined;
  }

  // ---------- primary ----------

  #tryListen() {
    if (this.closed) return;
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('browser-mcp-connector bridge\n');
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

    server.on('upgrade', (req, socket, head) => {
      // Block web pages: browsers always send an http(s) Origin for page-initiated
      // WebSockets. Extensions use chrome-extension://, local processes send none.
      const origin = req.headers.origin;
      if (origin && /^https?:\/\//i.test(origin)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      const path = (req.url || '/').split('?')[0];
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (path === '/relay') this.#onRelayClient(ws);
        else this.#onExtension(ws);
      });
    });

    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        log(`port ${this.port} in use, attaching to the existing bridge as a relay`);
        this.#connectRelay();
      } else {
        log('server error:', err.message);
        setTimeout(() => this.#tryListen(), 2000);
      }
    });

    server.listen(this.port, this.host, () => {
      this.mode = 'primary';
      this.server = server;
      this.wss = wss;
      log(`listening on ws://${this.host}:${this.port}`);
    });
  }

  #onExtension(ws) {
    this.extensions.add(ws);
    log(`extension connected (${this.extensions.size})`);
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
      } else if (msg.id != null) {
        this.#settle(msg);
      }
    });
    ws.on('close', () => {
      this.extensions.delete(ws);
      log(`extension disconnected (${this.extensions.size})`);
    });
    ws.on('error', () => {});
  }

  #onRelayClient(ws) {
    ws.on('message', async (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.id == null) return;
      try {
        const result = await this.#callExtension(msg.method, msg.params);
        ws.send(JSON.stringify({ id: msg.id, result }));
      } catch (err) {
        ws.send(JSON.stringify({ id: msg.id, error: err.message }));
      }
    });
    ws.on('error', () => {});
  }

  #callExtension(method, params) {
    // Prefer the most recently connected extension.
    const target = Array.from(this.extensions).reverse().find((s) => s.readyState === WebSocket.OPEN);
    if (!target) {
      throw new Error(
        'The Edge extension is not connected. Open Edge, make sure the "Browser MCP Connector" extension is enabled ' +
          `and its bridge URL is ws://${this.host}:${this.port}.`
      );
    }
    return this.#request(target, method, params);
  }

  // ---------- relay ----------

  #connectRelay() {
    if (this.closed) return;
    const ws = new WebSocket(`ws://${this.host}:${this.port}/relay`);
    ws.on('open', () => {
      this.mode = 'relay';
      this.relay = ws;
    });
    ws.on('message', (data) => {
      try {
        this.#settle(JSON.parse(data.toString()));
      } catch {
        /* ignore */
      }
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      this.relay = null;
      this.mode = 'starting';
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('Lost connection to the primary bridge.'));
        this.pending.delete(id);
      }
      // Primary probably exited: try to take over the port.
      setTimeout(() => this.#tryListen(), 500 + Math.random() * 500);
    });
  }

  // ---------- shared ----------

  #request(socket, method, params) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for the extension (${method}).`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  #settle(msg) {
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.result);
  }

  /** Call a method on the browser extension. */
  async call(method, params = {}) {
    if (this.mode === 'primary') return this.#callExtension(method, params);
    if (this.mode === 'relay' && this.relay?.readyState === WebSocket.OPEN) {
      return this.#request(this.relay, method, params);
    }
    throw new Error('Bridge is not ready yet, try again in a moment.');
  }
}
