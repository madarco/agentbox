// The hub-run GitHub device sign-in for a git account
// (docs/hub-git-accounts-plan.md): `POST /api/v1/settings/git-accounts/login`.
//
// The hub runs `gh auth login --web` in a throwaway `GH_CONFIG_DIR`, with no
// token in its env, no TTY and a no-op browser. gh prints the one-time code and
// the link on stderr and waits (measured on Linux and macOS); the client shows
// both and polls. On success the hub reads the token out of that folder, checks
// and stores it through the same path as a pasted token, and deletes the
// folder. Cancel, the timeout and a hub restart all kill gh and delete it.
//
// Same start / get / cancel shape as `account-login.ts`, but an in-process
// child rather than a detached worker: gh holds no container, so nothing has
// to outlive the hub, and the restart path is pure cleanup.
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { activeGitAccountsFile, maskTokens } from '@agentbox/relay';
import type {
  AccountResult,
  GitAccountAddView,
  GitAccountLoginView,
  GitAccountsBackend,
} from '../../../lib/boxes/backend-types';
import { parseGitAccountInput } from './git-accounts';

const execFileAsync = promisify(execFile);

export interface GitAccountLoginDeps {
  /** The add path (`createGitAccountsBackend().saveGitAccount`). */
  save: (
    input: unknown,
    opts: { allowDevice?: boolean; addedByUserId?: string | null },
  ) => Promise<AccountResult<GitAccountAddView>>;
  file?: () => string | null;
  inactiveReason: () => Promise<string>;
  /** Start `gh` with argv and env (tests pass a fake). */
  spawnGh?: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /** Read the signed-in token out of the sign-in's config folder. */
  readToken?: (host: string, configDir: string) => Promise<string>;
  /** Whether `pid` is a `gh auth login` (the restart sweep never signals anything else). */
  isGhLogin?: (pid: number) => boolean;
  now?: () => number;
  /** GitHub device codes live 15 minutes; so does a sign-in. */
  timeoutMs?: number;
  /** How long `start` waits for the code before answering `starting`. */
  startWaitMs?: number;
  pollMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const KEEP_FINISHED_MS = 30 * 60_000;
const MAX_LIVE = 4;
const SESSION_RE = /^[0-9a-f]{16}$/;
const CODE_RE = /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/;
const URL_RE = /(https?:\/\/[^\s]+\/login\/device)\b/;

/** The env gh's sign-in runs with: no token of any kind, no browser, its own config. */
export function ghLoginEnv(base: NodeJS.ProcessEnv, configDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of [
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'GH_ENTERPRISE_TOKEN',
    'GITHUB_ENTERPRISE_TOKEN',
    'GH_HOST',
    'GH_PROMPT_DISABLED',
  ]) {
    delete env[k];
  }
  env['GH_CONFIG_DIR'] = configDir;
  // Never open anything: the code and link go to the client that asked.
  env['GH_BROWSER'] = 'true';
  env['BROWSER'] = 'true';
  // Anything gh would write to git's global config (`--git-protocol https` may
  // offer to set up the credential helper) lands in the throwaway folder, not
  // in the hub machine's own config, which matters on an exposed PC.
  env['GIT_CONFIG_GLOBAL'] = join(configDir, 'gitconfig');
  env['GH_NO_UPDATE_NOTIFIER'] = '1';
  return env;
}

export function ghLoginArgs(host: string): string[] {
  return [
    'auth',
    'login',
    '--hostname',
    host,
    '--git-protocol',
    'https',
    '--web',
    '--insecure-storage',
    '--skip-ssh-key',
  ];
}

/** The code and the link gh printed so far (pure). */
export function parseGhLoginOutput(text: string): { userCode?: string; url?: string } {
  const code = CODE_RE.exec(text)?.[1];
  const url = URL_RE.exec(text)?.[1];
  return { ...(code ? { userCode: code } : {}), ...(url ? { url } : {}) };
}

function defaultSpawnGh(args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  return spawn('gh', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
}

async function defaultReadToken(host: string, configDir: string): Promise<string> {
  const { stdout } = await execFileAsync('gh', ['auth', 'token', '--hostname', host], {
    env: ghLoginEnv(process.env, configDir),
    timeout: 15_000,
  });
  return stdout.trim();
}

function defaultIsGhLogin(pid: number): boolean {
  let cmd = '';
  try {
    cmd = readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8')
      .split('\0')
      .join(' ');
  } catch {
    try {
      cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 5_000,
      });
    } catch {
      return false;
    }
  }
  return /\bgh\b/.test(cmd) && /\bauth login\b/.test(cmd);
}

interface Session {
  id: string;
  host: string;
  owners: string[];
  replace: boolean;
  /** The person who started the sign-in; the account is theirs. */
  by?: string | null;
  state: GitAccountLoginView['state'];
  userCode?: string;
  url?: string;
  result?: GitAccountAddView;
  error?: string;
  startedAt: number;
  updatedAt: number;
  child?: ChildProcess;
  timer?: NodeJS.Timeout;
  output: string;
}

export function createGitAccountLoginBackend(
  deps: GitAccountLoginDeps,
): Pick<
  GitAccountsBackend,
  'startGitAccountLogin' | 'getGitAccountLogin' | 'cancelGitAccountLogin'
> {
  const fileOf = deps.file ?? (() => activeGitAccountsFile());
  const spawnGh = deps.spawnGh ?? defaultSpawnGh;
  const readToken = deps.readToken ?? defaultReadToken;
  const isGhLogin = deps.isGhLogin ?? defaultIsGhLogin;
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startWaitMs = deps.startWaitMs ?? 15_000;
  const pollMs = deps.pollMs ?? 100;
  const sessions = new Map<string, Session>();

  const rootOf = (file: string): string => join(dirname(file), 'git-login');
  const live = (s: Session): boolean =>
    s.state === 'starting' || s.state === 'waiting' || s.state === 'saving';

  function view(s: Session): GitAccountLoginView {
    return {
      session: s.id,
      host: s.host,
      owners: s.owners,
      state: s.state,
      ...(s.userCode ? { userCode: s.userCode } : {}),
      ...(s.url ? { url: s.url } : {}),
      ...(s.result ? { result: s.result } : {}),
      ...(s.error ? { error: s.error } : {}),
      startedAt: new Date(s.startedAt).toISOString(),
      updatedAt: new Date(s.updatedAt).toISOString(),
      expiresAt: new Date(s.startedAt + timeoutMs).toISOString(),
    };
  }

  function set(s: Session, patch: Partial<Session>): void {
    Object.assign(s, patch, { updatedAt: now() });
  }

  async function cleanup(file: string, s: Session): Promise<void> {
    if (s.timer) clearTimeout(s.timer);
    const root = rootOf(file);
    await rm(join(root, s.id), { recursive: true, force: true }).catch(() => undefined);
    await rm(join(root, `${s.id}.pid`), { force: true }).catch(() => undefined);
  }

  function stop(s: Session): void {
    const child = s.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    }
  }

  function reap(): void {
    for (const [id, s] of sessions) {
      if (!live(s) && now() - s.updatedAt > KEEP_FINISHED_MS) sessions.delete(id);
    }
  }

  /**
   * A hub that stopped mid-sign-in left a gh process (if it outlived us) and a
   * folder that may hold a fresh token. Kill the one, delete the other.
   */
  async function sweep(file: string): Promise<void> {
    const root = rootOf(file);
    const names = await readdir(root).catch(() => [] as string[]);
    for (const name of names) {
      const id = name.replace(/\.pid$/, '');
      if (sessions.has(id)) continue;
      if (name.endsWith('.pid')) {
        const pid = Number((await readFile(join(root, name), 'utf8').catch(() => '')).trim());
        if (Number.isInteger(pid) && pid > 0 && isGhLogin(pid)) {
          try {
            process.kill(pid, 'SIGTERM');
          } catch {
            /* gone */
          }
        }
      }
      await rm(join(root, name), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const bootFile = fileOf();
  if (bootFile) void sweep(bootFile);
  // A hub stopping mid-sign-in takes its gh children with it; the next boot's
  // sweep deletes their folders.
  process.once('exit', () => {
    for (const s of sessions.values()) if (live(s)) stop(s);
  });

  async function finish(file: string, s: Session): Promise<void> {
    set(s, { state: 'saving' });
    let token = '';
    try {
      token = await readToken(s.host, join(rootOf(file), s.id));
    } catch (e) {
      set(s, {
        state: 'error',
        error: `signed in, but the token could not be read: ${maskTokens(e instanceof Error ? e.message : String(e))}`,
      });
      await cleanup(file, s);
      return;
    }
    await cleanup(file, s);
    if (!token) {
      set(s, { state: 'error', error: 'signed in, but gh returned no token' });
      return;
    }
    const r = await deps
      .save(
        { host: s.host, owners: s.owners, token, source: 'device', replace: s.replace },
        { allowDevice: true, addedByUserId: s.by ?? null },
      )
      .catch(
        (e: unknown): AccountResult<GitAccountAddView> => ({
          ok: false,
          code: 'conflict',
          error: e instanceof Error ? e.message : String(e),
        }),
      );
    if (r.ok) set(s, { state: 'done', result: r.value });
    else set(s, { state: 'error', error: maskTokens(r.error, [token]) });
  }

  async function begin(file: string, s: Session): Promise<void> {
    const root = rootOf(file);
    const dir = join(root, s.id);
    // Any failure before gh is watched fails the session, so it never sits in
    // `starting` (joined by later starts, counted against MAX_LIVE) forever.
    const fail = async (what: string, e: unknown): Promise<void> => {
      set(s, { state: 'error', error: `${what}: ${e instanceof Error ? e.message : String(e)}` });
      stop(s);
      await cleanup(file, s);
    };
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    } catch (e) {
      await fail('could not create the sign-in folder', e);
      return;
    }
    let child: ChildProcess;
    try {
      child = spawnGh(ghLoginArgs(s.host), ghLoginEnv(process.env, dir));
    } catch (e) {
      await fail('could not start gh', e);
      return;
    }
    s.child = child;
    // Listeners before any await: an async spawn error (ENOENT) with no
    // 'error' listener would crash the hub.
    const onData = (chunk: Buffer): void => {
      if (s.output.length < 64 * 1024) s.output += chunk.toString('utf8');
      const parsed = parseGhLoginOutput(s.output);
      if (s.state === 'starting' && parsed.userCode) {
        set(s, { state: 'waiting', userCode: parsed.userCode, url: parsed.url ?? s.url });
      } else if (parsed.url && !s.url) {
        set(s, { url: parsed.url });
      }
    };
    child.stderr?.on('data', onData);
    child.stdout?.on('data', onData);
    child.on('error', (err) => {
      if (!live(s)) return;
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
      set(s, {
        state: 'error',
        error: missing ? 'gh is not installed on the hub' : `gh failed: ${err.message}`,
      });
      void cleanup(file, s);
    });
    child.on('close', (code) => {
      if (s.state === 'cancelled' || s.state === 'error') return;
      if (code === 0) {
        void finish(file, s);
        return;
      }
      const last =
        s.output
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && !/clipboard/i.test(l))
          .pop() ?? '';
      set(s, {
        state: 'error',
        error: maskTokens(
          `the GitHub sign-in ended without a login (gh exited ${String(code)})${last ? `: ${last}` : ''}`,
        ),
      });
      void cleanup(file, s);
    });
    s.timer = setTimeout(() => {
      if (!live(s) || s.state === 'saving') return;
      set(s, {
        state: 'error',
        error: 'the sign-in code expired before it was approved; start again',
      });
      stop(s);
      void cleanup(file, s);
    }, timeoutMs);
    s.timer.unref?.();
    // For the restart sweep: which gh to kill if the hub dies mid-sign-in.
    try {
      if (child.pid) {
        await writeFile(join(root, `${s.id}.pid`), `${String(child.pid)}\n`, { mode: 0o600 });
        // gh may have finished while we wrote; its cleanup ran before the file existed.
        if (!live(s)) await rm(join(root, `${s.id}.pid`), { force: true });
      }
    } catch (e) {
      await fail('could not record the sign-in', e);
    }
  }

  async function waitForCode(s: Session): Promise<void> {
    const deadline = now() + startWaitMs;
    while (s.state === 'starting' && now() < deadline) {
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  return {
    async startGitAccountLogin(input, by) {
      const file = fileOf();
      if (!file) return { ok: false, code: 'conflict', error: await deps.inactiveReason() };
      const parsed = parseGitAccountInput(input, { requireToken: false });
      if (!parsed.ok) return { ok: false, code: 'invalid_request', error: parsed.error };
      const { host, owners, replace } = parsed.value;
      if (owners.length === 0) {
        return { ok: false, code: 'invalid_request', error: 'name at least one owner (--owner)' };
      }
      reap();
      const key = `${host} ${[...owners].sort().join(',')}`;
      const same = [...sessions.values()].find(
        (s) => live(s) && `${s.host} ${[...s.owners].sort().join(',')}` === key,
      );
      if (same && same.replace !== replace) {
        // Joining would drop (or add) the replace silently.
        return {
          ok: false,
          code: 'conflict',
          error: `a sign-in for ${owners.join(', ')} on ${host} is already in flight ${same.replace ? 'with' : 'without'} --replace; cancel it first`,
        };
      }
      if (same) return { ok: true, value: view(same) };
      if ([...sessions.values()].filter(live).length >= MAX_LIVE) {
        return {
          ok: false,
          code: 'conflict',
          error: 'too many sign-ins in flight; finish or cancel one first',
        };
      }
      const s: Session = {
        id: randomBytes(8).toString('hex'),
        host,
        owners,
        replace,
        by: by ?? null,
        state: 'starting',
        startedAt: now(),
        updatedAt: now(),
        output: '',
      };
      sessions.set(s.id, s);
      await begin(file, s);
      await waitForCode(s);
      return { ok: true, value: view(s) };
    },

    async getGitAccountLogin(session) {
      if (!SESSION_RE.test(session))
        return { ok: false, code: 'invalid_request', error: 'bad session id' };
      const s = sessions.get(session);
      if (!s) return { ok: false, code: 'not_found', error: `no sign-in ${session} on this hub` };
      return { ok: true, value: view(s) };
    },

    async cancelGitAccountLogin(session) {
      if (!SESSION_RE.test(session))
        return { ok: false, code: 'invalid_request', error: 'bad session id' };
      const s = sessions.get(session);
      if (!s) return { ok: false, code: 'not_found', error: `no sign-in ${session} on this hub` };
      if (live(s) && s.state !== 'saving') {
        set(s, { state: 'cancelled' });
        stop(s);
        const file = fileOf();
        if (file) await cleanup(file, s);
      }
      return { ok: true, value: view(s) };
    },
  };
}

/** Test seam: whether a sign-in folder is gone (the cleanup contract). */
export function gitLoginFolderExists(file: string, session: string): boolean {
  return existsSync(join(dirname(file), 'git-login', session));
}
