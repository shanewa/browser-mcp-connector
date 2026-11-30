// Tests the CLI in both roles:
// 1. as the bridge owner (no MCP server running, CLI waits for the extension);
// 2. as a relay through an existing bridge (MCP server or another CLI owns the port).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import assert from 'node:assert/strict';
import { Bridge } from '../src/bridge.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'src', 'cli.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runCli(args, { port, waitMs = 8000 }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, BROWSER_MCP_PORT: String(port), BMC_CLI_WAIT_MS: String(waitMs) }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// Fake extension: connects (retrying until the port is listening) and answers requests.
async function connectExtension(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const ws = await new Promise((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { origin: 'chrome-extension://test' } });
        socket.once('open', () => resolve(socket));
        socket.once('error', reject);
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'pong' || msg.id == null) return;
        if (msg.method === 'page_text') {
          ws.send(JSON.stringify({ id: msg.id, result: { tabId: 7, title: 'Fake', url: 'https://example.com', text: 'hello from cli', truncated: false, totalLength: 14 } }));
        } else if (msg.method === 'list_tabs') {
          ws.send(JSON.stringify({ id: msg.id, result: [{ tabId: 7, title: 'Fake', url: 'https://example.com' }] }));
        } else {
          ws.send(JSON.stringify({ id: msg.id, error: `unexpected ${msg.method}` }));
        }
      });
      return ws;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await sleep(200);
    }
  }
}

// 1. CLI owns the bridge; the extension connects while the CLI is waiting.
{
  const port = 18766;
  const run = runCli(['text'], { port });
  const ext = await connectExtension(port);
  const r = await run;
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /hello from cli/);
  ext.close();
  console.log('owner mode ok');
}

// 2. No extension at all -> clear error and non-zero exit.
{
  const r = await runCli(['tabs'], { port: 18767, waitMs: 1500 });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not connected/);
  console.log('no-extension error ok');
}

// 3. CLI relays through an existing bridge (here: a bridge owned by this test process).
{
  const port = 18768;
  const owner = new Bridge({ port });
  owner.start();
  const ext = await connectExtension(port);
  const r = await runCli(['tabs'], { port });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Fake/);
  ext.close();
  owner.stop();
  console.log('relay mode ok');
}

console.log('CLI ALL OK');
process.exit(0);
