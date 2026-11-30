#!/usr/bin/env node
// Command-line access to the same bridge the MCP server uses.
// Cursor's agent (or you) can run e.g. `node server/src/cli.mjs text` in the terminal.
//
// Works whether or not the Cursor MCP server is running:
// - if nothing owns the port, this process becomes the bridge and waits for the extension;
// - if the MCP server already owns the port, this process relays through it.
import fs from 'node:fs';
import path from 'node:path';
import { Bridge } from './bridge.mjs';

const USAGE = `Usage: node server/src/cli.mjs <command> [options]

Commands:
  tabs                      List open tabs
  text                      Visible text of the current tab
  dom                       HTML of the current tab
  query <css>               Elements matching a CSS selector
  selected                  Selected text and/or picked element
  console                   Console output and uncaught errors
  network                   fetch/XHR requests and resource timings
  screenshot                Save a screenshot, prints the file path

Options:
  --tab <id>        Target tab id (default: active tab of the focused window)
  --selector <css>  text/dom: limit to this element
  --max <n>         text/dom: max characters
  --limit <n>       query/console/network: max entries
  --html            query: include outerHTML
  --level <level>   console: log | info | warn | error | debug
  --url <text>      network: only URLs containing <text>
  --failed          network: only failed requests
  --format <fmt>    screenshot: jpeg | png
  --out <file>      screenshot: output file (default screenshot-<time>.jpg)
`;

const [command, ...rest] = process.argv.slice(2);
const flags = {};
const positional = [];
for (let i = 0; i < rest.length; i++) {
  const arg = rest[i];
  if (!arg.startsWith('--')) {
    positional.push(arg);
    continue;
  }
  const key = arg.slice(2);
  const next = rest[i + 1];
  if (key === 'failed' || key === 'html' || next === undefined || next.startsWith('--')) {
    flags[key] = true;
  } else {
    flags[key] = next;
    i++;
  }
}

const num = (v) => (v === undefined || v === true ? undefined : Number(v));
const tabId = num(flags.tab);
const json = (value) => JSON.stringify(value, null, 2);

const COMMANDS = {
  tabs: {
    method: 'list_tabs',
    params: () => ({}),
    format: json
  },
  text: {
    method: 'page_text',
    params: () => ({ tabId, selector: flags.selector, maxChars: num(flags.max) }),
    format: (r) =>
      `# ${r.title}\n${r.url}\n\n${r.text}` +
      (r.truncated ? `\n\n[truncated: showing ${r.text.length} of ${r.totalLength} characters, use --max]` : '')
  },
  dom: {
    method: 'page_dom',
    params: () => ({ tabId, selector: flags.selector, maxChars: num(flags.max) }),
    format: (r) => r.html + (r.truncated ? `\n<!-- truncated: ${r.totalLength} characters total, use --max -->` : '')
  },
  query: {
    method: 'query_selector',
    params: () => ({ tabId, selector: positional[0], limit: num(flags.limit), includeHtml: !!flags.html }),
    format: json
  },
  selected: {
    method: 'selected_element',
    params: () => ({ tabId }),
    format: json
  },
  console: {
    method: 'console_logs',
    params: () => ({ tabId, level: flags.level, limit: num(flags.limit) }),
    format: json
  },
  network: {
    method: 'network_requests',
    params: () => ({ tabId, urlFilter: flags.url, onlyFailed: !!flags.failed, limit: num(flags.limit) }),
    format: json
  },
  screenshot: {
    method: 'screenshot',
    params: () => ({ tabId, format: flags.format }),
    format: (r) => {
      const ext = r.mimeType === 'image/png' ? 'png' : 'jpg';
      const file = path.resolve(typeof flags.out === 'string' ? flags.out : `screenshot-${Date.now()}.${ext}`);
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      return `${file}\n${r.title} — ${r.url}`;
    }
  }
};

const spec = COMMANDS[command];
if (!spec) {
  process.stdout.write(USAGE);
  process.exit(command === undefined || command === 'help' ? 0 : 1);
}

// How long to wait for the extension to connect before giving up.
const WAIT_MS = Number(process.env.BMC_CLI_WAIT_MS || 15000);
// Errors that mean "not connected yet" rather than "the page call failed".
const RETRYABLE = /not connected|not ready|Lost connection/;

const bridge = new Bridge({ port: Number(process.env.BROWSER_MCP_PORT || 8765) });
bridge.start();

// Write to stdout/stderr and wait for the write to flush before exiting,
// so large outputs are not truncated when piped.
const finish = (code, text) => {
  const stream = code === 0 ? process.stdout : process.stderr;
  stream.write(text + '\n', () => {
    bridge.stop();
    process.exit(code);
  });
};

const deadline = Date.now() + WAIT_MS;
(async () => {
  for (;;) {
    try {
      const result = await bridge.call(spec.method, spec.params());
      return finish(0, spec.format(result));
    } catch (err) {
      if (RETRYABLE.test(err.message) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      return finish(1, `Error: ${err.message}`);
    }
  }
})();
