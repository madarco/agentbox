import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { stringify } from 'yaml';
import {
  E2E_HOME,
  E2E_HUB_PORT,
  E2E_PREFIX,
  E2E_ROOT,
  REAL_HOME,
  assertIsolatedHome,
} from './env.js';
import { VZ_CACHE_DIRS, stopE2eVzHelpers } from './vz.js';

const REAL_STATE = join(REAL_HOME, '.agentbox');
const STATE = join(E2E_HOME, '.agentbox');

/** Same filtered set `scripts/hub-test-vm.sh creds` copies: provider keys only, never the whole file. */
const PROVIDER_KEYS = [
  'HCLOUD_TOKEN',
  'HCLOUD_ENDPOINT',
  'E2B_API_KEY',
  'E2B_DOMAIN',
  'DAYTONA_API_KEY',
  'DAYTONA_JWT_TOKEN',
  'DAYTONA_PROJECT_ID',
  'DAYTONA_V2_API_URL',
  'VERCEL_TOKEN',
  'VERCEL_OIDC_TOKEN',
  'VERCEL_TEAM_ID',
  'VERCEL_PROJECT_ID',
  'VERCEL_AUTH_SOURCE',
];

const AGENT_CRED_FILES = [
  'claude-credentials.json',
  'codex-credentials.json',
  'opencode-credentials.json',
];

/**
 * Copy the logins the run's boxes renewed back to the real `~/.agentbox`. A renewal
 * rotates the refresh token, so the copy the run started from is dead afterwards:
 * left alone, the user's own boxes (and the next run, which copies it again) fail to
 * sign in. Newest file wins, so a login the user renewed meanwhile is kept.
 */
export function syncBackRenewedLogins(log: (line: string) => void = () => {}): void {
  for (const f of AGENT_CRED_FILES) {
    const run = join(STATE, f);
    const real = join(REAL_STATE, f);
    if (!existsSync(run) || !existsSync(real)) continue;
    if (statSync(run).mtimeMs <= statSync(real).mtimeMs) continue;
    if (readFileSync(run).equals(readFileSync(real))) continue;
    copyFileSync(run, real);
    chmodSync(real, 0o600);
    log(`copied the renewed ${f} back to ~/.agentbox`);
  }
}

/**
 * Host-side agent config the CLI reads when seeding a box (logins, settings). Linked,
 * not copied, so an e2e run sees exactly what the user's own `agentbox claude` would.
 */
const LINKED = [
  '.claude',
  '.claude.json',
  '.docker',
  '.codex',
  '.config/opencode',
  '.local/share/opencode',
  // macOS finds the login keychain through HOME; without it a host claude (S7's manager)
  // has only `.claude/.credentials.json`, which goes stale.
  'Library/Keychains',
];

export interface HomeOptions {
  /** Keep the previous run's `<provider>-prepared.json` so S1 can skip the bake. */
  reuseBake: boolean;
}

export function readSecretsEnv(path = join(REAL_STATE, 'secrets.env')): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m?.[1]) out.set(m[1], (m[2] ?? '').replace(/^"(.*)"$/, '$1'));
  }
  return out;
}

/**
 * Build a fresh e2e `$HOME`. Wipes the previous one (keeping prepared-state files and
 * the remote-docker host list on `--reuse-bake`), then seeds only what a logged-in user would have: provider keys,
 * agent-login backups, the agent config dirs, a git identity and a login-shell profile
 * that puts the e2e install first on PATH (the tray shells `zsh -lc agentbox`).
 */
export function bootstrapHome(opts: HomeOptions): void {
  assertIsolatedHome();
  // A previous run that died before its own write-back.
  syncBackRenewedLogins();

  const kept = new Map<string, Buffer>();
  if (opts.reuseBake && existsSync(STATE)) {
    for (const f of readdirSync(STATE)) {
      // `remote-docker-hosts.json` registers the host the remote-docker bake is
      // keyed by: without it a run that skips S1 has no `docker:<host>` to create on.
      if (f.endsWith('-prepared.json') || f === 'remote-docker-hosts.json') {
        kept.set(f, readFileSync(join(STATE, f)));
      }
    }
  }
  const keptConfig =
    opts.reuseBake && existsSync(join(STATE, 'config.yaml'))
      ? readFileSync(join(STATE, 'config.yaml'), 'utf8')
      : undefined;

  stopE2eVzHelpers();
  const vzKeep = join(E2E_ROOT, 'vz-keep');
  stashVz(vzKeep, opts.reuseBake);

  rmSync(E2E_HOME, { recursive: true, force: true });
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  mkdirSync(join(E2E_HOME, 'tmux'), { recursive: true, mode: 0o700 });

  for (const [f, buf] of kept) writeFileSync(join(STATE, f), buf);
  restoreVz(vzKeep);

  writeFileSync(join(STATE, 'config.yaml'), stringify(e2eConfig(keptConfig)));

  const secrets = readSecretsEnv();
  const lines = PROVIDER_KEYS.filter((k) => secrets.has(k)).map((k) => `${k}=${secrets.get(k)}`);
  writeFileSync(join(STATE, 'secrets.env'), `${lines.join('\n')}\n`, { mode: 0o600 });

  for (const f of AGENT_CRED_FILES) {
    const src = join(REAL_STATE, f);
    if (!existsSync(src)) continue;
    copyFileSync(src, join(STATE, f));
    chmodSync(join(STATE, f), 0o600);
  }
  // A missing marker makes every command start the (TTY-only) install wizard.
  writeFileSync(
    join(STATE, 'setup-complete.json'),
    JSON.stringify({ completedAt: new Date().toISOString(), provider: 'docker' }),
  );

  for (const rel of LINKED) {
    const src = join(REAL_HOME, rel);
    if (!existsSync(src)) continue;
    const dest = join(E2E_HOME, rel);
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(src, dest);
  }

  const git = (key: string): string => {
    try {
      return execFileSync('git', ['config', '--global', key], {
        encoding: 'utf8',
        env: { ...process.env, HOME: REAL_HOME },
      }).trim();
    } catch {
      return '';
    }
  };
  writeFileSync(
    join(E2E_HOME, '.gitconfig'),
    [
      '[user]',
      `\tname = ${git('user.name') || 'AgentBox E2E'}`,
      `\temail = ${git('user.email') || 'e2e@agent-box.sh'}`,
      '[credential "https://github.com"]',
      '\thelper = !gh auth git-credential',
      '[init]',
      '\tdefaultBranch = main',
      '[commit]',
      '\tgpgsign = false',
      '',
    ].join('\n'),
  );
  writeFileSync(join(E2E_HOME, '.zprofile'), `export PATH="${join(E2E_PREFIX, 'bin')}:$PATH"\n`);
}

/**
 * Move the vz download and build caches (and, on `--reuse-bake`, the baked bases) out of
 * the home before it is wiped: a macOS bake alone downloads a 26 GB IPSW. Same volume,
 * so a rename.
 */
function stashVz(keep: string, reuseBake: boolean): void {
  rmSync(keep, { recursive: true, force: true });
  const vz = join(STATE, 'vz');
  if (!existsSync(vz)) return;
  mkdirSync(keep, { recursive: true });
  for (const name of [...VZ_CACHE_DIRS, ...(reuseBake ? ['bases'] : [])]) {
    if (existsSync(join(vz, name))) renameSync(join(vz, name), join(keep, name));
  }
}

/**
 * Put the stashed vz dirs back. A cache the e2e home has never filled is seeded from the
 * user's own `~/.agentbox/vz` with APFS clones (`cp -c`: no extra disk, the original is
 * only read); a failed clone just means the bake downloads it.
 */
function restoreVz(keep: string): void {
  const vz = join(STATE, 'vz');
  mkdirSync(vz, { recursive: true });
  if (existsSync(keep)) {
    for (const name of readdirSync(keep)) renameSync(join(keep, name), join(vz, name));
    rmSync(keep, { recursive: true, force: true });
  }
  if (process.platform !== 'darwin') return;
  for (const name of ['ipsw', 'images']) {
    const src = join(REAL_STATE, 'vz', name);
    if (existsSync(join(vz, name)) || !existsSync(src)) continue;
    try {
      execFileSync('cp', ['-cRp', src, join(vz, name)], { stdio: 'ignore' });
    } catch {
      rmSync(join(vz, name), { recursive: true, force: true });
    }
  }
}

function e2eConfig(previous: string | undefined): Record<string, unknown> {
  // Keep the image pins a previous bake wrote (`box.image<Provider>`), nothing else.
  const box: Record<string, unknown> = {};
  if (previous) {
    for (const line of previous.split('\n')) {
      const m = /^\s+(image[A-Z][A-Za-z]*):\s*(\S+)/.exec(line);
      if (m?.[1] && m[2]) box[m[1]] = m[2];
    }
  }
  return {
    schema: 1,
    relay: { port: E2E_HUB_PORT },
    // Portless is a machine-wide proxy on 80/443; S4 checks the loopback URL instead.
    portless: { enabled: false },
    box: {
      ...box,
      // The per-agent config volumes are engine-global; an e2e box must not write the user's.
      isolateClaudeConfig: true,
      isolateCodexConfig: true,
      isolateOpencodeConfig: true,
    },
    queue: { maxConcurrent: 8 },
    autopause: { maxRunningBoxes: 20 },
  };
}
