import { Command } from 'commander';
import { spawn } from 'node:child_process';
import type { BrowserOpenRpcParams, BrowserOpenRpcResult } from '@agentbox/relay';
import { postRpc } from '../relay-rpc.js';

/** Hard cap on the in-box `agent-browser open` so a wedged launch can't hang xdg-open. */
const OPEN_TIMEOUT_MS = 30_000;

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Open the URL in the box's own browser via agent-browser. `agent-browser
 * open` starts the persistent headed session on first call and reuses it
 * after — so this both ensures the browser is running and navigates it. It
 * renders to DISPLAY=:1, i.e. the VNC view (`agentbox screen`).
 */
function openInBoxBrowser(url: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn('agent-browser', ['open', '--headed', url], { stdio: 'inherit' });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      process.stderr.write(
        `agentbox-ctl open: agent-browser timed out after ${String(OPEN_TIMEOUT_MS)}ms\n`,
      );
      resolve(124);
    }, OPEN_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      process.stderr.write(`agentbox-ctl open: ${String(err.message ?? err)}\n`);
      resolve(126);
    });
  });
}

/**
 * Hand a URL to the relay, which decides where it opens: the human's machine,
 * the box's own screen, or a choice of the two (`box.openLinksIn`). When the
 * relay does not take it (no relay, an older one, or a headless one that
 * mirrors nothing) the box opens it in its own browser, as it always did.
 */
export const openCommand = new Command('open')
  .description("Open a URL where the human is (your machine or the box's screen)")
  .argument('<url>', 'http(s) URL to open')
  .action(async (url: string) => {
    if (!isHttpUrl(url)) {
      process.stderr.write(`agentbox-ctl open: only http/https URLs are allowed: ${url}\n`);
      process.exit(64);
    }
    const out = await postRpc<BrowserOpenRpcParams>(
      'browser.open',
      { url },
      { errorPrefix: 'agentbox-ctl open', quiet: true },
    );
    const routed =
      out.status === 200 && (out.parsed as BrowserOpenRpcResult | null)?.routed === true;
    if (routed) process.exit(0);
    process.exit(await openInBoxBrowser(url));
  });
