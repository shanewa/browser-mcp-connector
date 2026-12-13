#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Bridge } from './bridge.mjs';

const port = Number(process.env.BROWSER_MCP_PORT || 8765);
const bridge = new Bridge({ port });
bridge.start();

const server = new McpServer({ name: 'browser-mcp-connector', version: '0.1.0' });

const tabId = z.number().int().optional().describe('Target tab id (see list_tabs). Defaults to the active tab of the focused Edge window.');
const maxChars = (def) => z.number().int().positive().optional().describe(`Maximum characters to return (default ${def}).`);

const asText = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });

/** Wrap a bridge call so errors are returned to the model instead of crashing the tool. */
const tool = (method, transform = asText) => async (args) => {
  try {
    return transform(await bridge.call(method, args));
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: err.message }] };
  }
};

server.registerTool(
  'list_tabs',
  { description: 'List all open Edge tabs (id, title, url, whether active).', inputSchema: {} },
  tool('list_tabs')
);

server.registerTool(
  'get_current_page_text',
  {
    description: 'Get the visible text (innerText) of the current Edge tab, plus its URL and title.',
    inputSchema: {
      tabId,
      selector: z.string().optional().describe('Optional CSS selector to limit the text to one element.'),
      maxChars: maxChars(50000)
    }
  },
  tool('page_text')
);

server.registerTool(
  'get_page_dom',
  {
    description:
      'Get the HTML of the current Edge tab (scripts, styles, comments removed; long attributes truncated). Use `selector` to fetch only a subtree.',
    inputSchema: {
      tabId,
      selector: z.string().optional().describe('Optional CSS selector; defaults to the whole document.'),
      maxChars: maxChars(100000)
    }
  },
  tool('page_dom')
);

server.registerTool(
  'query_selector',
  {
    description: 'Find elements by CSS selector in the current tab and return tag, attributes, text, rect and a unique selector for each.',
    inputSchema: {
      tabId,
      selector: z.string().describe('CSS selector.'),
      limit: z.number().int().positive().max(100).optional().describe('Max elements to return (default 20).'),
      includeHtml: z.boolean().optional().describe('Include outerHTML of each element.')
    }
  },
  tool('query_selector')
);

server.registerTool(
  'get_selected_element',
  {
    description:
      'Get what the user selected in the current tab: the highlighted text (with its container element) and the element picked via the extension "Pick element" button or the right-click menu "Cursor MCP: pick this element" (HTML, text, attributes, computed style, rect).',
    inputSchema: { tabId }
  },
  tool('selected_element')
);

server.registerTool(
  'get_console_logs',
  {
    description:
      'Get console output and uncaught errors captured on the current tab since the page loaded (needs the extension to have been active at page load).',
    inputSchema: {
      tabId,
      level: z.enum(['log', 'info', 'warn', 'error', 'debug']).optional().describe('Only return this level.'),
      limit: z.number().int().positive().max(500).optional().describe('Most recent N entries (default 100).'),
      clear: z.boolean().optional().describe('Clear the buffer after reading.')
    }
  },
  tool('console_logs')
);

server.registerTool(
  'get_network_requests',
  {
    description:
      'Get fetch/XHR requests (method, url, status, duration) captured on the current tab, plus Resource Timing entries for all loaded resources.',
    inputSchema: {
      tabId,
      urlFilter: z.string().optional().describe('Only include URLs containing this substring.'),
      onlyFailed: z.boolean().optional().describe('Only failed requests (network error or non-2xx/3xx).'),
      limit: z.number().int().positive().max(300).optional().describe('Most recent N entries (default 100).'),
      includeResourceTiming: z.boolean().optional().describe('Include performance resource entries (default true).')
    }
  },
  tool('network_requests')
);

server.registerTool(
  'take_screenshot',
  {
    description: 'Capture a screenshot of the visible area of a tab. If tabId is given and the tab is in the background it is brought to the front.',
    inputSchema: {
      tabId,
      format: z.enum(['jpeg', 'png']).optional().describe('Image format (default jpeg).'),
      quality: z.number().int().min(1).max(100).optional().describe('JPEG quality (default 70).')
    }
  },
  tool('screenshot', (r) => ({
    content: [
      { type: 'text', text: `${r.title} — ${r.url}` },
      { type: 'image', data: r.data, mimeType: r.mimeType }
    ]
  }))
);

server.registerTool(
  'get_page_snapshot',
  {
    description:
      'Get a structured snapshot of visible interactive elements (buttons, links, inputs, tabs, etc.) on the current Edge tab, each labeled with a short ref (e1, e2, ...) that can be passed to click_element or type_text.',
    inputSchema: {
      tabId,
      selector: z.string().optional().describe('Optional CSS selector to scope the snapshot to a subtree.'),
      maxElements: z.number().int().positive().max(500).optional().describe('Max interactive elements to list (default 200).')
    }
  },
  tool('page_snapshot', (r) =>
    asText(
      `# ${r.title}\n${r.url}\n\n${r.snapshot || '(no visible interactive elements)'}` +
        (r.truncated ? `\n\n[truncated: showing ${r.count} of ${r.totalCandidates} elements]` : '')
    )
  )
);

server.registerTool(
  'click_element',
  {
    description:
      'Click a button, link, or other element on the current Edge tab. Prefer passing `ref` from get_page_snapshot (e.g. "e3"), or pass a CSS `selector`.',
    inputSchema: {
      tabId,
      ref: z.string().optional().describe('Element ref from get_page_snapshot (e.g. "e1").'),
      selector: z.string().optional().describe('CSS selector (used if ref is not provided).'),
      doubleClick: z.boolean().optional().describe('Whether to also dispatch a dblclick event.')
    }
  },
  tool('click_element')
);

server.registerTool(
  'type_text',
  {
    description:
      'Type or fill text into an input, textarea, select, or contenteditable element on the current Edge tab. Pass `ref` from get_page_snapshot or a CSS `selector`.',
    inputSchema: {
      tabId,
      ref: z.string().optional().describe('Element ref from get_page_snapshot (e.g. "e3").'),
      selector: z.string().optional().describe('CSS selector (used if ref is not provided).'),
      text: z.string().describe('Text to enter (or option value for <select>).'),
      clear: z.boolean().optional().describe('Clear existing value before typing (default true).'),
      submit: z.boolean().optional().describe('Press Enter / submit the form after typing (default false).')
    }
  },
  tool('type_text')
);

server.registerTool(
  'navigate_page',
  {
    description: 'Navigate the current Edge tab to an http(s) URL, or go back, forward, or reload.',
    inputSchema: {
      tabId,
      url: z.string().optional().describe('Destination http:// or https:// URL.'),
      action: z.enum(['back', 'forward', 'reload']).optional().describe('History/reload action instead of navigating to a URL.')
    }
  },
  tool('navigate')
);

await server.connect(new StdioServerTransport());

const shutdown = () => {
  bridge.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stdin.on('close', shutdown);
