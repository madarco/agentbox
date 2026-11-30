import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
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
