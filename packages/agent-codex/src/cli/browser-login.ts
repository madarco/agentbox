import { createHash, randomUUID } from 'node:crypto';
import { execa } from 'execa';
import {
  log,
  runAgentLogin,
  stripAnsi,
  trimUrl,
  URL_BODY,
  type AgentLoginSpec,
  type SignInResult,
} from '@agentbox/cli-kit';
import { readDockerVolumeFiles } from '@agentbox/sandbox-docker';
import { SHARED_CODEX_VOLUME } from '../docker-sync.js';
import { startCodexCallbackForwarder, type CodexCallbackForwarder } from './browser-callback.js';

const AUTH_URL = new RegExp(`https://auth\\.openai\\.com/oauth/authorize\\?${URL_BODY}+`, 'g');
const CALLBACK_PORTS = new Set([1455, 1457]);
const OWNER_LABEL = 'io.agentbox.codex-browser-login';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function loginFingerprint(volume: string, image: string): Promise<string | null> {
  const text = (
    await readDockerVolumeFiles(volume, image, ['auth.json'], async (args) => {
      const result = await execa('docker', args, { reject: false, timeout: 10_000 });
      return { exitCode: result.exitCode ?? 1, stdout: result.stdout, stderr: result.stderr };
    })
  )['auth.json'];
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !record(parsed) ||
    !record(parsed['tokens']) ||
    (parsed['auth_mode'] !== undefined && parsed['auth_mode'] !== 'chatgpt')
  )
    return null;
  const tokens = parsed['tokens'];
  if (
    !['access_token', 'id_token', 'refresh_token'].every((key) => {
      const token = tokens[key];
      return typeof token === 'string' && token.length > 0;
    })
  )
    return null;
  return createHash('sha256').update(text).digest('hex');
}

export function codexBrowserCallbackPort(authUrl: string): number | null {
  try {
    const auth = new URL(authUrl);
    const redirect = new URL(auth.searchParams.get('redirect_uri') ?? '');
    const port = Number(redirect.port);
    return auth.origin === 'https://auth.openai.com' &&
      auth.pathname === '/oauth/authorize' &&
      auth.searchParams.get('response_type') === 'code' &&
      Boolean(auth.searchParams.get('state')) &&
      Boolean(auth.searchParams.get('code_challenge')) &&
      auth.searchParams.get('code_challenge_method') === 'S256' &&
      redirect.protocol === 'http:' &&
      ['localhost', '127.0.0.1'].includes(redirect.hostname) &&
      CALLBACK_PORTS.has(port) &&
      redirect.pathname === '/auth/callback' &&
      !redirect.username &&
      !redirect.password &&
      !redirect.search &&
      !redirect.hash
      ? port
      : null;
  } catch {
    return null;
  }
}

export const CODEX_BROWSER_LOGIN_SPEC: AgentLoginSpec = {
  agent: 'codex',
  defaultArgs: [],
  detect(buffer) {
    // Wait for a complete line: PTY chunks can split the redirect URI or state.
    const complete = stripAnsi(buffer).split('\n').slice(0, -1).join('\n');
    for (const match of complete.matchAll(AUTH_URL)) {
      const url = trimUrl(match[0]);
      return codexBrowserCallbackPort(url) === null
        ? { kind: 'unsupported', reason: 'Codex printed an unsupported browser callback URL.' }
        : { kind: 'browser-only', url };
    }
    return null;
  },
};

function buildCodexBrowserLoginCreateArgv(
  image: string,
  volume: string,
  name: string,
  owner: string,
): string[] {
  if (
    !volume.startsWith(`${SHARED_CODEX_VOLUME}-acct-`) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(volume)
  ) {
    throw new Error('Codex browser login requires a named account volume.');
  }
  return [
    'create',
    '--name',
    name,
    '--label',
    `${OWNER_LABEL}=${owner}`,
    '-e',
    'DISPLAY=',
    '-v',
    `${volume}:/home/vscode/.codex`,
    '--user',
    'vscode',
    image,
    // Native login exits before its callback bytes necessarily leave the exec
    // bridge. Keep PID 1 alive until the host finishes draining those bytes.
    'node',
    '-e',
    'setInterval(() => {}, 60000)',
  ];
}

function browserLoginError(exitCode: number | undefined): string {
  if (exitCode === 0)
    return 'Codex browser login did not write fresh ChatGPT credentials; retry the browser login.';
  if (exitCode === undefined)
    return 'Codex browser login did not complete; retry the browser login.';
  return `Codex browser login exited with code ${String(exitCode)}.`;
}

/** Browser OAuth stays in its named helper; only the callback transport runs here. */
export async function signInToCodexBrowser(image: string, volume: string): Promise<SignInResult> {
  const owner = randomUUID();
  const name = `agentbox-codex-login-${owner}`;
  const args = buildCodexBrowserLoginCreateArgv(image, volume, name, owner);
  const abort = new AbortController();
  const cancel = (): void => abort.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  let container: string | undefined;
  let forwarder: CodexCallbackForwarder | undefined;
  let pendingForwarder: Promise<void> | undefined;
  let callbackError: string | undefined;
  let offered = false;
  let createAttempted = false;
  let creationUncertain = false;

  const runLogin = async (): Promise<SignInResult> => {
    const before = await loginFingerprint(volume, image);
    // Record the created ID before starting native login; cleanup never selects
    // an existing container by a reusable name or touches the credential volume.
    createAttempted = true;
    const created = await execa('docker', args, { reject: false, timeout: 30_000 });
    const id = created.stdout.trim();
    creationUncertain = created.timedOut || (created.exitCode === 0 && !/^[a-f0-9]{64}$/.test(id));
    if (created.exitCode !== 0 || !/^[a-f0-9]{64}$/.test(id)) {
      return { ok: false, error: 'Could not create the isolated Codex browser login helper.' };
    }
    container = id;
    if (abort.signal.aborted) return { ok: false, cancelled: true };

    const started = await execa('docker', ['start', id], { reject: false, timeout: 10_000 });
    if (started.exitCode !== 0) {
      return { ok: false, error: 'Could not start the isolated Codex browser login helper.' };
    }
    if (abort.signal.aborted) return { ok: false, cancelled: true };

    const result = await runAgentLogin({
      spec: CODEX_BROWSER_LOGIN_SPEC,
      dockerArgv: [
        'exec',
        '-it',
        '--user',
        'vscode',
        id,
        'codex',
        '-c',
        'cli_auth_credentials_store="file"',
        'login',
      ],
      // Native errors may contain OAuth response details. Publish only the
      // validated approval URL and allowlisted outcomes, never the raw stream.
      writeRaw: () => {},
      getInput: () => null,
      // A native /success request can exit zero without completing OAuth.
      // Existing credentials therefore cannot prove a named renewal worked.
      verify: async () => {
        const after = await loginFingerprint(volume, image);
        return after !== null && after !== before;
      },
      signal: abort.signal,
      onPhase(phase, update) {
        if (phase !== 'awaiting-approval' || !update?.url || pendingForwarder) return;
        const url = update.url;
        const port = codexBrowserCallbackPort(url);
        if (port === null) {
          abort.abort();
          return;
        }
        pendingForwarder = startCodexCallbackForwarder(id, port, () => {
          callbackError = 'The Codex browser callback listener failed.';
          abort.abort();
        })
          .then((ready) => {
            forwarder = ready;
            if (abort.signal.aborted) return;
            offered = true;
            log.info('Open this URL on this computer and approve the Codex sign-in:');
            process.stdout.write(`\n  ${url}\n\n`);
          })
          .catch((error: unknown) => {
            callbackError =
              error instanceof Error
                ? error.message
                : 'Could not prepare the Codex browser callback.';
            abort.abort();
          });
      },
    });
    await pendingForwarder;
    if (callbackError) return { ok: false, error: callbackError };
    if (abort.signal.aborted) return { ok: false, cancelled: true };
    if (result.ok && offered) return { ok: true };
    return { ok: false, error: result.unsupported ?? browserLoginError(result.exitCode) };
  };

  let outcome: SignInResult;
  try {
    outcome = await runLogin();
  } catch {
    creationUncertain = createAttempted && container === undefined;
    outcome = {
      ok: false,
      error: 'Codex browser login failed; no device-code fallback was attempted.',
    };
  } finally {
    abort.abort();
    await pendingForwarder;
    try {
      await forwarder?.close();
    } catch {
      outcome = { ok: false, error: 'Could not close the owned Codex browser callback.' };
    }
    if (!container && createAttempted) {
      // A lost create response can still leave a helper. Inspect only this
      // invocation's random name, and remove it only with the matching label.
      const inspected = await execa(
        'docker',
        [
          'inspect',
          '--type',
          'container',
          '--format',
          `{{.Id}} {{index .Config.Labels "${OWNER_LABEL}"}}`,
          name,
        ],
        { reject: false, timeout: 10_000 },
      ).catch(() => null);
      const [id, label] = inspected?.stdout.trim().split(/\s+/) ?? [];
      if (inspected?.exitCode === 0 && id && /^[a-f0-9]{64}$/.test(id) && label === owner) {
        container = id;
      } else if (creationUncertain) {
        outcome = {
          ok: false,
          error: `Could not confirm cleanup of the owned login helper ${name}; check Docker before retrying.`,
        };
      }
    }
    if (container) {
      const removed = await execa('docker', ['rm', '-f', container], {
        reject: false,
        timeout: 10_000,
      }).catch(() => null);
      if (!removed || removed.exitCode !== 0)
        outcome = {
          ok: false,
          error: 'Could not remove the owned Codex login helper; check Docker before retrying.',
        };
    }
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
  return outcome;
}
