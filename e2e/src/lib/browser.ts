import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './exec.js';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export function browserAvailable(): boolean {
  return existsSync(CHROME);
}

/**
 * Screenshot a page with headless Chrome. A wall-clock `--timeout`, not
 * `--virtual-time-budget`: the signed-in hub UI keeps an SSE stream open, so virtual
 * time never advances and Chrome never writes the file. A throwaway
 * profile keeps the user's own Chrome profile out of it.
 */
export async function screenshot(url: string, out: string, log: string): Promise<void> {
  // A busy hub mid-run can miss the wall-clock timeout and leave a blank white page
  // (~6 KB); a rendered hub page is well over 100 KB. Retry a blank shot.
  for (let attempt = 1; ; attempt++) {
    await shootOnce(url, out, log);
    if (statSync(out).size > BLANK_PAGE_BYTES || attempt === 3) return;
    await new Promise((r) => setTimeout(r, 5000));
  }
}

const BLANK_PAGE_BYTES = 20_000;

async function shootOnce(url: string, out: string, log: string): Promise<void> {
  rmSync(out, { force: true });
  const profile = mkdtempSync(join(tmpdir(), 'e2e-chrome-'));
  try {
    await run(
      CHROME,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        `--user-data-dir=${profile}`,
        '--window-size=1400,1000',
        '--timeout=30000',
        `--screenshot=${out}`,
        url,
      ],
      { log, timeoutMs: 120_000, allowFail: true },
    );
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
  if (!existsSync(out)) throw new Error(`headless Chrome wrote no screenshot for ${url}`);
}

/**
 * Screenshot a page `settleMs` after it loads, over the DevTools protocol. For a page
 * whose picture arrives after load: a noVNC viewer paints "Connecting..." at load, and
 * `--screenshot` shoots at load (its `--timeout` only caps the wait for it).
 */
export async function screenshotAfter(
  url: string,
  out: string,
  log: string,
  settleMs: number,
): Promise<void> {
  rmSync(out, { force: true });
  const profile = mkdtempSync(join(tmpdir(), 'e2e-chrome-'));
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      `--user-data-dir=${profile}`,
      '--window-size=1400,1000',
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  appendFileSync(log, `$ chrome (devtools) ${url}; screenshot after ${String(settleMs)}ms\n`);
  try {
    const portFile = join(profile, 'DevToolsActivePort');
    const until = Date.now() + 30_000;
    while (!existsSync(portFile) || readFileSync(portFile, 'utf8').split('\n').length < 2) {
      if (Date.now() > until) throw new Error('headless Chrome opened no DevTools port');
      await sleep(200);
    }
    const port = readFileSync(portFile, 'utf8').split('\n')[0]?.trim() ?? '';
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
      type: string;
      webSocketDebuggerUrl: string;
    }[];
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('headless Chrome has no page target');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('DevTools WebSocket failed'));
    });
    let next = 0;
    const pending = new Map<number, (r: { result?: { data?: string }; error?: unknown }) => void>();
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data)) as {
        id?: number;
        result?: { data?: string };
        error?: unknown;
      };
      if (msg.id !== undefined) pending.get(msg.id)?.(msg);
    };
    const call = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<{ result?: { data?: string }; error?: unknown }>((resolve) => {
        const id = ++next;
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });
    await call('Page.enable');
    await call('Page.navigate', { url });
    await sleep(settleMs);
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    ws.close();
    if (!shot.result?.data)
      throw new Error(`no screenshot for ${url}: ${JSON.stringify(shot.error)}`);
    writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  } finally {
    chrome.kill('SIGKILL');
    await sleep(300);
    rmSync(profile, { recursive: true, force: true });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
