// Runs in the page's MAIN world at document_start.
// Records console output, uncaught errors and fetch/XHR requests into a ring
// buffer that the background script reads on demand (via scripting.executeScript).
(() => {
  if (window.__BMC__) return;

  const MAX_CONSOLE = 500;
  const MAX_NETWORK = 300;
  const store = { console: [], network: [], startedAt: Date.now() };
  Object.defineProperty(window, '__BMC__', { value: store, enumerable: false });

  const push = (list, max, item) => {
    list.push(item);
    if (list.length > max) list.splice(0, list.length - max);
  };

  const safeString = (value, depth = 0) => {
    try {
      if (typeof value === 'string') return value;
      if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
      if (value === undefined) return 'undefined';
      if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
      if (typeof value === 'symbol') return value.toString();
      if (value instanceof Node) return `<${(value.nodeName || '').toLowerCase()}>`;
      if (value && typeof value === 'object') {
        if (depth > 0) return '[Object]';
        const seen = new WeakSet();
        const json = JSON.stringify(value, (_k, v) => {
          if (typeof v === 'object' && v !== null) {
            if (seen.has(v)) return '[Circular]';
            seen.add(v);
          }
          if (typeof v === 'function') return `[Function ${v.name || 'anonymous'}]`;
          if (typeof v === 'bigint') return `${v}n`;
          return v;
        });
        return json && json.length > 2000 ? json.slice(0, 2000) + '…' : json;
      }
      return String(value);
    } catch {
      return '[Unserializable]';
    }
  };

  // ---- console ----
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level];
    console[level] = function (...args) {
      try {
        push(store.console, MAX_CONSOLE, {
          t: Date.now(),
          level,
          text: args.map((a) => safeString(a)).join(' ')
        });
      } catch {
        /* ignore */
      }
      return original.apply(this, args);
    };
  }

  window.addEventListener('error', (e) => {
    push(store.console, MAX_CONSOLE, {
      t: Date.now(),
      level: 'error',
      text: `Uncaught ${e.message}`,
      source: e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : undefined,
      stack: e.error && e.error.stack ? String(e.error.stack).slice(0, 2000) : undefined
    });
  });
  window.addEventListener('unhandledrejection', (e) => {
    push(store.console, MAX_CONSOLE, {
      t: Date.now(),
      level: 'error',
      text: `Unhandled promise rejection: ${safeString(e.reason)}`
    });
  });

  // ---- fetch ----
  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function (input, init) {
      const started = Date.now();
      let url = '';
      let method = 'GET';
      try {
        url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        method = (init && init.method) || (input && input.method) || 'GET';
      } catch {
        /* ignore */
      }
      return originalFetch.apply(this, arguments).then(
        (res) => {
          push(store.network, MAX_NETWORK, {
            t: started,
            type: 'fetch',
            method: String(method).toUpperCase(),
            url: String(url),
            status: res.status,
            ok: res.ok,
            durationMs: Date.now() - started
          });
          return res;
        },
        (err) => {
          push(store.network, MAX_NETWORK, {
            t: started,
            type: 'fetch',
            method: String(method).toUpperCase(),
            url: String(url),
            error: safeString(err),
            durationMs: Date.now() - started
          });
          throw err;
        }
      );
    };
  }

  // ---- XMLHttpRequest ----
  const XHR = window.XMLHttpRequest;
  if (XHR) {
    const open = XHR.prototype.open;
    const send = XHR.prototype.send;
    XHR.prototype.open = function (method, url) {
      this.__bmc = { method: String(method).toUpperCase(), url: String(url) };
      return open.apply(this, arguments);
    };
    XHR.prototype.send = function () {
      const meta = this.__bmc;
      if (meta) {
        const started = Date.now();
        const done = (error) => () => {
          push(store.network, MAX_NETWORK, {
            t: started,
            type: 'xhr',
            method: meta.method,
            url: meta.url,
            status: error ? undefined : this.status,
            ok: error ? false : this.status >= 200 && this.status < 400,
            error: error ? error : undefined,
            durationMs: Date.now() - started
          });
        };
        this.addEventListener('load', done(null));
        this.addEventListener('error', done('network error'));
        this.addEventListener('abort', done('aborted'));
        this.addEventListener('timeout', done('timeout'));
      }
      return send.apply(this, arguments);
    };
  }
})();
