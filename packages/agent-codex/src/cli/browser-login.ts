/**
 * Codex's native browser login, for `--browser`.
 *
 * The device-code flow (`codex login --device-auth`) is the default because it
 * needs nothing from this computer, but some ChatGPT accounts and workspaces
 * have device-code sign-in turned off. `codex login` without it is the flow
 * codex uses on a desktop: a listener on `localhost:1455` and an authorize URL
 * that redirects back to it. Run in a container, that listener is out of the
 * browser's reach, so the callback port is carried in from this computer
 * (`runLoopbackLogin`).
 */
import {
  log,
  loginContainerName,
  openCommandLog,
  runLoopbackLogin,
  stripAnsi,
  trimUrl,
  URL_BODY,
  type LoopbackLoginOptions,
  type LoopbackLoginResult,
} from '@agentbox/cli-kit';
import { openOnHost } from '@agentbox/sandbox-core';
import type { DockerRun } from '@agentbox/sandbox-docker';
import {
  buildCodexBrowserLoginRunArgv,
  isCodexChatgptAuth,
  readCodexVolumeAuth,
} from '../docker-sync.js';

// The authorize URL, once its line has ended (output arrives in chunks, and a
// URL cut mid-way would carry no redirect_uri yet).
const CODEX_AUTHORIZE_URL = new RegExp(
  `https://${URL_BODY}*/oauth/authorize\\?${URL_BODY}*(?=\\s)`,
  'i',
);

/** The authorize URL `codex login` printed, or null while there is none yet. */
export function detectCodexAuthorizeUrl(output: string): string | null {
  const m = stripAnsi(output).match(CODEX_AUTHORIZE_URL);
  return m ? trimUrl(m[0]) : null;
}

export interface CodexBrowserLoginOptions {
  image: string;
  /** The config volume the login writes `auth.json` into (a named account's, or the shared one). */
  volume: string;
  /** Open the URL in this computer's browser too (it is always printed). Default true. */
  openBrowser?: boolean;
  /** Test seams. */
  docker?: DockerRun;
  signal?: AbortSignal;
  run?: (o: LoopbackLoginOptions) => Promise<LoopbackLoginResult>;
  open?: (url: string) => void;
}

/**
 * Sign in to Codex in the browser. A Ctrl+C (or SIGTERM) cancels it; the
 * caller drops a half-created account volume on any failure.
 */
export async function runCodexBrowserLogin(
  o: CodexBrowserLoginOptions,
): Promise<LoopbackLoginResult> {
  const cmdLog = openCommandLog('codex-login');
  const abort = new AbortController();
  const onSignal = (): void => abort.abort();
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  if (!o.signal) for (const s of signals) process.on(s, onSignal);
  const forwardAbort = (): void => abort.abort();
  o.signal?.addEventListener('abort', forwardAbort, { once: true });
  if (o.signal?.aborted) abort.abort();
  const container = loginContainerName('agentbox-codex-login');
  const open = o.open ?? openOnHost;
  try {
    return await (o.run ?? runLoopbackLogin)({
      agent: 'codex',
      container,
      dockerArgv: buildCodexBrowserLoginRunArgv({ volume: o.volume, image: o.image, container }),
      detectUrl: detectCodexAuthorizeUrl,
      readCredential: () => readCodexVolumeAuth(o.volume, o.image, o.docker),
      isUsable: isCodexChatgptAuth,
      onUrl: (url, port) => {
        log.info('Sign in to Codex in your browser (opening it now). If it did not open, go to:');
        process.stdout.write(`\n  ${url}\n\n`);
        log.info(
          `The sign-in returns to localhost:${String(port)} on this computer, which forwards it to the login. Waiting for it; Ctrl+C cancels.`,
        );
        if (o.openBrowser !== false) open(url);
      },
      signal: abort.signal,
      log: (line) => cmdLog.write(line),
    });
  } finally {
    if (!o.signal) for (const s of signals) process.off(s, onSignal);
    o.signal?.removeEventListener('abort', forwardAbort);
    cmdLog.close();
  }
}
