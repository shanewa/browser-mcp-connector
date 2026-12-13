// MV3 service worker: keeps a WebSocket open to the local MCP bridge and
// answers requests (get page text / DOM / selection / console / network / ...).

const DEFAULT_URL = 'ws://127.0.0.1:8765';
const HEARTBEAT_MS = 20000;
const RECONNECT_MS = 3000;

let ws = null;
let heartbeat = null;
let reconnectTimer = null;
let status = 'disconnected'; // disconnected | connecting | connected | disabled

// ---------- settings / status ----------

async function getSettings() {
  const s = await chrome.storage.local.get({ enabled: true, serverUrl: DEFAULT_URL });
  return { enabled: s.enabled !== false, serverUrl: s.serverUrl || DEFAULT_URL };
}

function setStatus(next) {
  status = next;
  const connected = next === 'connected';
  chrome.action.setBadgeText({ text: connected ? 'ON' : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: '#16a34a' }).catch(() => {});
}

// ---------- WebSocket ----------

function clearTimers() {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function disconnect() {
  clearTimers();
  if (ws) {
    ws.onclose = null;
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    ws = null;
  }
}

async function connect() {
  const { enabled, serverUrl } = await getSettings();
  if (!enabled) {
    disconnect();
    setStatus('disabled');
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  setStatus('connecting');
  let socket;
  try {
    socket = new WebSocket(serverUrl);
  } catch {
    setStatus('disconnected');
    scheduleReconnect();
    return;
  }
  ws = socket;

  socket.onopen = () => {
    setStatus('connected');
    socket.send(JSON.stringify({ type: 'hello', client: 'edge-extension', version: chrome.runtime.getManifest().version }));
    heartbeat = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping' }));
    }, HEARTBEAT_MS);
  };
  socket.onmessage = (ev) => onMessage(socket, ev.data);
  socket.onerror = () => {};
  socket.onclose = () => {
    if (ws === socket) ws = null;
    clearTimers();
    setStatus('disconnected');
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, RECONNECT_MS);
}

async function onMessage(socket, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (!msg || msg.type === 'pong' || msg.id == null) return;
  try {
    const handler = methods[msg.method];
    if (!handler) throw new Error(`Unknown method: ${msg.method}`);
    const result = await handler(msg.params || {});
    socket.send(JSON.stringify({ id: msg.id, result }));
  } catch (err) {
    socket.send(JSON.stringify({ id: msg.id, error: err && err.message ? err.message : String(err) }));
  }
}

// ---------- tab helpers ----------

const isScriptable = (url) => /^(https?|file|ftp):/i.test(url || '');

async function resolveTab(tabId) {
  if (tabId != null) return chrome.tabs.get(tabId);
  let win = null;
  try {
    win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
  } catch {
    /* ignore */
  }
  const query = win ? { active: true, windowId: win.id } : { active: true, lastFocusedWindow: true };
  const tabs = await chrome.tabs.query(query);
  if (!tabs.length) throw new Error('No active tab found.');
  return tabs[0];
}

async function resolveScriptableTab(tabId) {
  const tab = await resolveTab(tabId);
  if (!isScriptable(tab.url)) {
    throw new Error(`The active tab (${tab.url || 'unknown url'}) cannot be read by extensions (browser-internal or store page).`);
  }
  return tab;
}

async function callContent(tabId, method, params) {
  const send = () => chrome.tabs.sendMessage(tabId, { target: 'bmc-content', method, params }, { frameId: 0 });
  let res;
  try {
    res = await send();
  } catch {
    // Content script missing (tab opened before install) -> inject and retry.
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    res = await send();
  }
  if (!res) throw new Error('No response from the page.');
  if (res.error) throw new Error(res.error);
  return res.result;
}

function pageInfo(tab) {
  return { tabId: tab.id, windowId: tab.windowId, url: tab.url, title: tab.title };
}

// ---------- methods exposed to the MCP bridge ----------

const methods = {
  async list_tabs() {
    const tabs = await chrome.tabs.query({});
    return tabs.map((t) => ({
      tabId: t.id,
      windowId: t.windowId,
      active: t.active,
      title: t.title,
      url: t.url
    }));
  },

  async page_text({ tabId, selector, maxChars } = {}) {
    const tab = await resolveScriptableTab(tabId);
    return { tabId: tab.id, ...(await callContent(tab.id, 'page_text', { selector, maxChars })) };
  },

  async page_dom({ tabId, selector, maxChars } = {}) {
    const tab = await resolveScriptableTab(tabId);
    return { tabId: tab.id, ...(await callContent(tab.id, 'page_dom', { selector, maxChars })) };
  },

  async query_selector({ tabId, selector, limit, includeHtml } = {}) {
    const tab = await resolveScriptableTab(tabId);
    return { tabId: tab.id, ...(await callContent(tab.id, 'query_selector', { selector, limit, includeHtml })) };
  },

  async selected_element({ tabId } = {}) {
    const tab = await resolveScriptableTab(tabId);
    return { tabId: tab.id, ...(await callContent(tab.id, 'selected_element', {})) };
  },

  async page_snapshot({ tabId, selector, maxElements } = {}) {
    const tab = await resolveScriptableTab(tabId);
    return { tabId: tab.id, ...(await callContent(tab.id, 'page_snapshot', { selector, maxElements })) };
  },

  async click_element({ tabId, ref, selector, doubleClick } = {}) {
    const tab = await resolveScriptableTab(tabId);
    return { tabId: tab.id, ...(await callContent(tab.id, 'click_element', { ref, selector, doubleClick })) };
  },

  async type_text({ tabId, ref, selector, text, clear, submit } = {}) {
    const tab = await resolveScriptableTab(tabId);
    return { tabId: tab.id, ...(await callContent(tab.id, 'type_text', { ref, selector, text, clear, submit })) };
  },

  async navigate({ tabId, url, action } = {}) {
    const tab = await resolveTab(tabId);
    if (action === 'back') {
      await chrome.tabs.goBack(tab.id);
    } else if (action === 'forward') {
      await chrome.tabs.goForward(tab.id);
    } else if (action === 'reload') {
      await chrome.tabs.reload(tab.id);
    } else if (url) {
      if (!/^https?:\/\//i.test(url)) {
        throw new Error('Only http:// and https:// URLs are allowed.');
      }
      await chrome.tabs.update(tab.id, { url });
    } else {
      throw new Error('Provide either url or action (back | forward | reload).');
    }
    const updated = await chrome.tabs.get(tab.id);
    return { ok: true, ...pageInfo(updated) };
  },

  async console_logs({ tabId, level, limit = 100, clear = false } = {}) {
    const tab = await resolveScriptableTab(tabId);
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      args: [level || null, limit, clear],
      func: (level, limit, clear) => {
        const store = window.__BMC__;
        if (!store) return null;
        let items = store.console;
        if (level) items = items.filter((i) => i.level === level);
        const out = items.slice(-limit);
        if (clear) store.console.length = 0;
        return { total: items.length, items: out };
      }
    });
    if (!result) {
      return { ...pageInfo(tab), items: [], note: 'Recorder not installed on this page yet. Reload the tab to start capturing.' };
    }
    return { ...pageInfo(tab), ...result };
  },

  async network_requests({ tabId, urlFilter, onlyFailed = false, limit = 100, includeResourceTiming = true } = {}) {
    const tab = await resolveScriptableTab(tabId);
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      args: [urlFilter || null, onlyFailed, limit, includeResourceTiming],
      func: (urlFilter, onlyFailed, limit, includeResourceTiming) => {
        const store = window.__BMC__;
        const matches = (u) => !urlFilter || String(u).includes(urlFilter);
        let requests = (store ? store.network : []).filter((r) => matches(r.url));
        if (onlyFailed) requests = requests.filter((r) => r.error || r.ok === false);
        requests = requests.slice(-limit);
        let resources = [];
        if (includeResourceTiming && !onlyFailed) {
          resources = performance
            .getEntriesByType('resource')
            .filter((e) => matches(e.name))
            .slice(-limit)
            .map((e) => ({
              url: e.name,
              initiator: e.initiatorType,
              durationMs: Math.round(e.duration),
              transferSize: e.transferSize,
              status: e.responseStatus || undefined
            }));
        }
        return { recorder: !!store, requests, resources };
      }
    });
    return { ...pageInfo(tab), ...result };
  },

  async screenshot({ tabId, format = 'jpeg', quality = 70 } = {}) {
    const tab = await resolveTab(tabId);
    if (!tab.active) await chrome.tabs.update(tab.id, { active: true });
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: format === 'png' ? 'png' : 'jpeg',
      quality
    });
    const [header, data] = dataUrl.split(',');
    return { ...pageInfo(tab), mimeType: header.match(/data:(.*?);/)[1], data };
  }
};

// ---------- context menu & popup messages ----------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'bmc-pick',
    title: 'Cursor MCP: pick this element',
    contexts: ['all']
  });
  connect();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'bmc-pick' || !tab) return;
  try {
    await callContent(tab.id, 'pick_context', {});
  } catch {
    /* ignore */
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'bmc-background') return;
  (async () => {
    switch (msg.type) {
      case 'status': {
        const settings = await getSettings();
        sendResponse({ status, ...settings });
        break;
      }
      case 'settings': {
        await chrome.storage.local.set(msg.values);
        disconnect();
        await connect();
        sendResponse({ status, ...(await getSettings()) });
        break;
      }
      case 'reconnect': {
        disconnect();
        await connect();
        sendResponse({ status });
        break;
      }
      case 'pick': {
        try {
          const tab = await resolveScriptableTab();
          await callContent(tab.id, 'start_pick', {});
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: err.message });
        }
        break;
      }
      default:
        sendResponse({ error: 'unknown message' });
    }
  })();
  return true;
});

// ---------- keep-alive / startup ----------

chrome.alarms.create('bmc-reconnect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'bmc-reconnect') connect();
});
chrome.runtime.onStartup.addListener(connect);

connect();
