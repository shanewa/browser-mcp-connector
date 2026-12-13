// Isolated-world content script: extracts page content on request from the
// background script and implements the "pick element" feature.
(() => {
  if (window.__BMC_CONTENT__) return;
  window.__BMC_CONTENT__ = true;

  let lastContextTarget = null;
  let picked = null; // last element chosen by the user (picker or context menu)
  let pickCleanup = null;
  const refMap = new Map(); // ref ("e1", "e2", ...) -> Element from last page_snapshot

  document.addEventListener(
    'contextmenu',
    (e) => {
      lastContextTarget = e.target instanceof Element ? e.target : null;
    },
    true
  );

  // ---------- helpers ----------

  const truncate = (str, max) => {
    const s = str == null ? '' : String(str);
    if (!max || s.length <= max) return { value: s, truncated: false, length: s.length };
    return { value: s.slice(0, max), truncated: true, length: s.length };
  };

  const cssPath = (el) => {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      let part = node.nodeName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.nodeName === node.nodeName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    if (parts.length === 0 || (parts[0] && !parts[0].startsWith('#'))) parts.unshift('html');
    return parts.join(' > ');
  };

  const STYLE_PROPS = [
    'display', 'position', 'color', 'backgroundColor', 'fontFamily', 'fontSize', 'fontWeight',
    'width', 'height', 'margin', 'padding', 'border', 'opacity', 'visibility', 'zIndex'
  ];

  const sanitizedOuterHtml = (el, max) => {
    const clone = el.cloneNode(true);
    cleanClone(clone);
    return truncate(clone.outerHTML, max);
  };

  const cleanClone = (root) => {
    if (root.nodeType !== 1) return;
    root.querySelectorAll('script, style, noscript, template, link[rel="stylesheet"]').forEach((n) => n.remove());
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT);
    const comments = [];
    while (walker.nextNode()) comments.push(walker.currentNode);
    comments.forEach((c) => c.remove());
    const all = [root, ...root.querySelectorAll('*')];
    for (const n of all) {
      for (const attr of Array.from(n.attributes)) {
        if (attr.value.length > 300) n.setAttribute(attr.name, attr.value.slice(0, 300) + '…');
      }
    }
  };

  const describeElement = (el, { maxHtml = 6000, maxText = 3000, withStyle = true } = {}) => {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const out = {
      tag: el.nodeName.toLowerCase(),
      id: el.id || undefined,
      classes: el.classList ? Array.from(el.classList) : [],
      selector: cssPath(el),
      attributes: Object.fromEntries(
        Array.from(el.attributes).map((a) => [a.name, a.value.length > 300 ? a.value.slice(0, 300) + '…' : a.value])
      ),
      text: truncate((el.innerText ?? el.textContent ?? '').trim(), maxText),
      html: sanitizedOuterHtml(el, maxHtml),
      rect: {
        x: Math.round(rect.x), y: Math.round(rect.y),
        width: Math.round(rect.width), height: Math.round(rect.height)
      }
    };
    if ('value' in el && typeof el.value === 'string' && el.type !== 'password') out.value = el.value;
    if (withStyle) {
      const cs = getComputedStyle(el);
      out.computedStyle = Object.fromEntries(STYLE_PROPS.map((p) => [p, cs[p]]));
    }
    return out;
  };

  const resolveRoot = (selector) => {
    if (!selector) return document.documentElement;
    const el = document.querySelector(selector);
    if (!el) throw new Error(`No element matches selector: ${selector}`);
    return el;
  };

  // ---------- handlers ----------

  const handlers = {
    ping: () => ({ ok: true }),

    page_text({ selector, maxChars = 50000 } = {}) {
      const root = selector ? resolveRoot(selector) : document.body;
      const text = (root.innerText ?? root.textContent ?? '').trim();
      const t = truncate(text, maxChars);
      return {
        url: location.href,
        title: document.title,
        text: t.value,
        truncated: t.truncated,
        totalLength: t.length
      };
    },

    page_dom({ selector, maxChars = 100000 } = {}) {
      const root = resolveRoot(selector);
      const html = sanitizedOuterHtml(root, maxChars);
      return {
        url: location.href,
        title: document.title,
        selector: selector || 'html',
        html: html.value,
        truncated: html.truncated,
        totalLength: html.length
      };
    },

    query_selector({ selector, limit = 20, includeHtml = false } = {}) {
      if (!selector) throw new Error('selector is required');
      const nodes = Array.from(document.querySelectorAll(selector));
      return {
        url: location.href,
        selector,
        count: nodes.length,
        elements: nodes.slice(0, limit).map((el) => {
          const d = describeElement(el, { maxHtml: includeHtml ? 2000 : 0, maxText: 500, withStyle: false });
          if (!includeHtml) delete d.html;
          return d;
        })
      };
    },

    selected_element() {
      const sel = window.getSelection();
      let selection = null;
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        const container = range.commonAncestorContainer;
        const anchor = container.nodeType === 1 ? container : container.parentElement;
        const frag = range.cloneContents();
        const wrap = document.createElement('div');
        wrap.appendChild(frag);
        cleanClone(wrap);
        selection = {
          text: truncate(sel.toString(), 20000),
          html: truncate(wrap.innerHTML, 20000),
          container: describeElement(anchor, { maxHtml: 3000, maxText: 1000, withStyle: false })
        };
      }
      const pickedAlive = picked && picked.isConnected ? picked : null;
      return {
        url: location.href,
        title: document.title,
        selection,
        pickedElement: pickedAlive ? describeElement(pickedAlive) : null,
        hint:
          !selection && !pickedAlive
            ? 'Nothing selected. Select text on the page, or use the extension popup / right-click menu to pick an element.'
            : undefined
      };
    },

    start_pick() {
      startPicker();
      return { ok: true };
    },

    pick_context() {
      if (!lastContextTarget) throw new Error('No right-clicked element recorded on this page.');
      setPicked(lastContextTarget);
      return { ok: true };
    }
  };

  // ---------- picker ----------

  const toast = (message) => {
    const el = document.createElement('div');
    el.textContent = message;
    el.style.cssText =
      'all:initial;position:fixed;z-index:2147483647;left:50%;top:16px;transform:translateX(-50%);' +
      'background:#1f2937;color:#fff;font:13px/1.4 system-ui,sans-serif;padding:8px 14px;border-radius:8px;' +
      'box-shadow:0 4px 16px rgba(0,0,0,.3);';
    (document.documentElement || document.body).appendChild(el);
    setTimeout(() => el.remove(), 2200);
  };

  const setPicked = (el) => {
    picked = el;
    toast(`Cursor MCP: picked <${el.nodeName.toLowerCase()}> — read it with get_selected_element`);
  };

  const startPicker = () => {
    if (pickCleanup) pickCleanup();
    const box = document.createElement('div');
    box.style.cssText =
      'all:initial;position:fixed;z-index:2147483646;pointer-events:none;border:2px solid #2563eb;' +
      'background:rgba(37,99,235,.15);box-sizing:border-box;display:none;';
    document.documentElement.appendChild(box);

    const onMove = (e) => {
      const el = e.target;
      if (!(el instanceof Element)) return;
      const r = el.getBoundingClientRect();
      box.style.display = 'block';
      box.style.left = `${r.left}px`;
      box.style.top = `${r.top}px`;
      box.style.width = `${r.width}px`;
      box.style.height = `${r.height}px`;
    };
    const onClick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const el = e.target;
      cleanup();
      if (el instanceof Element) setPicked(el);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') cleanup();
    };
    const cleanup = () => {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      box.remove();
      pickCleanup = null;
    };
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    pickCleanup = cleanup;
    toast('Cursor MCP: click an element to pick it (Esc to cancel)');
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'bmc-content') return;
    const fn = handlers[msg.method];
    if (!fn) {
      sendResponse({ error: `Unknown content method: ${msg.method}` });
      return;
    }
    try {
      sendResponse({ result: fn(msg.params || {}) });
    } catch (err) {
      sendResponse({ error: err && err.message ? err.message : String(err) });
    }
  });
})();
