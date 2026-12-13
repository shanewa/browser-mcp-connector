// Smoke test: starts two MCP server processes (primary + relay), attaches a fake
// "extension" to the WebSocket, and calls tools through MCP over stdio.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebSocket } from 'ws';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const PORT = 18765;
const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const connect = async () => {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [entry], env: { ...process.env, BROWSER_MCP_PORT: String(PORT) } })
  );
  return client;
};

const primary = await connect();
await sleep(500);
const relay = await connect();
await sleep(500);

const tools = (await primary.listTools()).tools.map((t) => t.name);
console.log('tools:', tools.join(', '));
assert.ok(tools.includes('get_current_page_text'));
assert.ok(tools.includes('get_page_snapshot'));
assert.ok(tools.includes('click_element'));
assert.ok(tools.includes('type_text'));
assert.ok(tools.includes('navigate_page'));

// no extension yet -> graceful error
let res = await primary.callTool({ name: 'list_tabs', arguments: {} });
assert.equal(res.isError, true);
console.log('no-extension error ok:', res.content[0].text.slice(0, 60));

// web-page origin must be rejected
await new Promise((resolve) => {
  const bad = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { origin: 'https://evil.example' } });
  bad.on('open', () => assert.fail('http origin should be rejected'));
  bad.on('error', () => resolve());
  bad.on('close', () => resolve());
});
console.log('http origin rejected ok');

// fake extension
const ext = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { origin: 'chrome-extension://abc' } });
await new Promise((r) => ext.on('open', r));
ext.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.method === 'page_text') ext.send(JSON.stringify({ id: msg.id, result: { title: 'T', text: 'hello ' + (msg.params.selector || '') } }));
  else if (msg.method === 'screenshot') ext.send(JSON.stringify({ id: msg.id, result: { title: 'T', url: 'u', mimeType: 'image/png', data: 'AAAA' } }));
  else if (msg.method === 'page_snapshot') ext.send(JSON.stringify({ id: msg.id, result: { title: 'T', url: 'u', count: 1, totalCandidates: 1, truncated: false, snapshot: '- button "Submit" [ref=e1]' } }));
  else if (msg.method === 'click_element') ext.send(JSON.stringify({ id: msg.id, result: { ok: true, clicked: { tag: 'button', label: 'Submit', ref: msg.params.ref } } }));
  else ext.send(JSON.stringify({ id: msg.id, error: 'nope' }));
});

res = await primary.callTool({ name: 'get_current_page_text', arguments: { selector: 'main' } });
assert.match(res.content[0].text, /hello main/);
console.log('primary call ok');

res = await relay.callTool({ name: 'get_current_page_text', arguments: {} });
assert.match(res.content[0].text, /hello/);
console.log('relay call ok');

res = await relay.callTool({ name: 'take_screenshot', arguments: {} });
assert.equal(res.content[1].type, 'image');
console.log('image ok');

res = await relay.callTool({ name: 'get_page_snapshot', arguments: {} });
assert.match(res.content[0].text, /\[ref=e1\]/);
res = await relay.callTool({ name: 'click_element', arguments: { ref: 'e1' } });
assert.match(res.content[0].text, /Submit/);
console.log('snapshot + click ok');

res = await relay.callTool({ name: 'list_tabs', arguments: {} });
assert.equal(res.isError, true);
assert.match(res.content[0].text, /nope/);
console.log('error propagation ok');

// primary dies -> relay takes over the port
await primary.close();
await sleep(2500);
ext.close();
await sleep(200);
const ext2 = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { origin: 'chrome-extension://abc' } });
await new Promise((r, j) => { ext2.on('open', r); ext2.on('error', j); });
ext2.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  ext2.send(JSON.stringify({ id: msg.id, result: { title: 'T2', text: 'takeover' } }));
});
res = await relay.callTool({ name: 'get_current_page_text', arguments: {} });
assert.match(res.content[0].text, /takeover/);
console.log('takeover ok');

ext2.close();
await relay.close();
console.log('ALL OK');
process.exit(0);
