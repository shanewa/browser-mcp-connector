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

  const INTERACTIVE_SELECTOR = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'textarea',
    'select',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="combobox"]',
    '[role="textbox"]',
    '[contenteditable="true"]'
  ].join(',');

  const isVisible = (el) => {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  };

  const elementRole = (el) => {
    const role = el.getAttribute('role');
    if (role) return role;
    const tag = el.nodeName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return tag;
  };

  const elementLabel = (el) => {
    const raw =
      el.getAttribute('aria-label') ||
      el.getAttribute('title') ||
      el.getAttribute('placeholder') ||
      el.getAttribute('alt') ||
      (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.innerText) ||
      el.innerText ||
      el.textContent ||
      (el.nodeName === 'INPUT' && (el.type === 'submit' || el.type === 'button') ? el.value : '') ||
      '';
    return raw.replace(/\s+/g, ' ').trim().slice(0, 120);
  };

  const resolveTarget = ({ ref, selector } = {}) => {
    if (ref) {
      const el = refMap.get(String(ref));
      if (!el) throw new Error(`Unknown ref "${ref}". Call get_page_snapshot first.`);
      if (!el.isConnected) throw new Error(`Element "${ref}" is no longer in the DOM. Call get_page_snapshot again.`);
      return el;
    }
    if (selector) {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`No element matches selector: ${selector}`);
      return el;
    }
    throw new Error('Either ref or selector is required.');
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
    },

    page_snapshot({ selector, maxElements = 200 } = {}) {
      const root = selector ? resolveRoot(selector) : document.body || document.documentElement;
      refMap.clear();
      const candidates = Array.from(root.querySelectorAll(INTERACTIVE_SELECTOR)).filter(isVisible);
      const lines = [];
      let idx = 0;
      for (const el of candidates) {
        if (idx >= maxElements) break;
        const ref = `e${++idx}`;
        refMap.set(ref, el);
        const role = elementRole(el);
        const label = elementLabel(el);
        const extras = [];
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') extras.push('[disabled]');
        if (el.checked || el.getAttribute('aria-checked') === 'true') extras.push('[checked]');
        if (el.getAttribute('aria-expanded') === 'true') extras.push('[expanded]');
        if (el === document.activeElement) extras.push('[active]');
        let line = `- ${role}`;
        if (label) line += ` ${JSON.stringify(label)}`;
        if (extras.length) line += ` ${extras.join(' ')}`;
        line += ` [ref=${ref}]`;
        if (el.nodeName === 'A' && el.getAttribute('href')) {
          line += ` href=${JSON.stringify(el.getAttribute('href').slice(0, 120))}`;
        } else if ('value' in el && typeof el.value === 'string' && el.type !== 'password' && el.value && el.nodeName !== 'BUTTON') {
          line += ` value=${JSON.stringify(el.value.slice(0, 80))}`;
        }
        lines.push(line);
      }
      return {
        url: location.href,
        title: document.title,
        count: idx,
        totalCandidates: candidates.length,
        truncated: candidates.length > maxElements,
        snapshot: lines.join('\n')
      };
    },

    click_element({ ref, selector, doubleClick = false } = {}) {
      const el = resolveTarget({ ref, selector });
      el.scrollIntoView({ block: 'center', inline: 'center' });
      if (typeof el.focus === 'function') el.focus();
      el.click();
      if (doubleClick) {
        el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
      }
      return {
        ok: true,
        url: location.href,
        clicked: {
          tag: el.nodeName.toLowerCase(),
          role: elementRole(el),
          label: elementLabel(el),
          selector: cssPath(el),
          href: el.nodeName === 'A' ? el.href : undefined
        }
      };
    },

    type_text({ ref, selector, text = '', clear = true, submit = false } = {}) {
      const el = resolveTarget({ ref, selector });
      const value = String(text);
      el.scrollIntoView({ block: 'center', inline: 'center' });
      if (typeof el.focus === 'function') el.focus();

      if (el.isContentEditable) {
        if (clear) el.textContent = '';
        el.textContent = (el.textContent || '') + value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
      } else if (el.nodeName === 'INPUT' || el.nodeName === 'TEXTAREA') {
        const proto = el.nodeName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        const next = clear ? value : `${el.value || ''}${value}`;
        if (setter) setter.call(el, next);
        else el.value = next;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (el.nodeName === 'SELECT') {
        el.value = value;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        throw new Error(`Element <${el.nodeName.toLowerCase()}> is not editable.`);
      }

      if (submit) {
        const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
        const downNotCanceled = el.dispatchEvent(new KeyboardEvent('keydown', opts));
        el.dispatchEvent(new KeyboardEvent('keypress', opts));
        el.dispatchEvent(new KeyboardEvent('keyup', opts));
        if (downNotCanceled && el.form && typeof el.form.requestSubmit === 'function') {
          el.form.requestSubmit();
        }
      }

      return {
        ok: true,
        url: location.href,
        target: { tag: el.nodeName.toLowerCase(), selector: cssPath(el) },
        length: value.length
      };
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
