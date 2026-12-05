// How `agentbox-ctl daemon` is started so it outlives the command that started
// it. On Linux that is a detached child (bootstrap, and the client's revive).
// On darwin (a vz-macos box) it is a launchd job, which also restarts the
// daemon after a crash. The job is loaded from a plist under /run/agentbox, not
// from ~/Library/LaunchAgents: like the detached child on Linux it lasts for
// one boot, and after a reboot the host's bootstrap starts it again with that
// boot's env. launchd does not hand a job its caller's env, so bootstrap writes
// its own env to a 0600 file the job sources before exec'ing the daemon.
import { execFile } from 'node:child_process';
import { closeSync, fchmodSync, openSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';

export const CTL_LAUNCHD_LABEL = 'sh.agent-box.ctl';
export const CTL_LAUNCHD_PLIST = `/run/agentbox/${CTL_LAUNCHD_LABEL}.plist`;
export const CTL_DAEMON_ENV_FILE = '/run/agentbox/ctl-daemon.env';

/** Bootstrap-only and token-bearing: never written to disk for the daemon. */
const BOOTSTRAP_ONLY_ENV = new Set(['AGENTBOX_CLONE_URL']);

export type CommandRunner = (cmd: string, args: string[]) => Promise<number>;

const runQuiet: CommandRunner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: 10_000 }, (err) => {
      if (!err) resolve(0);
      else resolve(typeof err.code === 'number' ? err.code : 1);
    });
  });

function shQuote(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/** `export NAME='value'` lines for `sh`; names sh cannot export are left out. */
export function daemonEnvFile(env: Readonly<Record<string, string | undefined>>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || BOOTSTRAP_ONLY_ENV.has(k)) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    lines.push(`export ${k}=${shQuote(v)}`);
  }
  return lines.join('\n') + '\n';
}

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * The job: source the env file, then exec the daemon. KeepAlive on an unclean
 * exit only, so a crash is restarted but a SIGTERM shutdown (exit 0) stays down,
 * as a detached daemon does on Linux.
 */
export function ctlLaunchdPlist(opts: {
  program: readonly string[];
  envFile: string;
  logFile: string;
}): string {
  const argv = ['/bin/sh', '-c', '. "$0" && exec "$@"', opts.envFile, ...opts.program];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${CTL_LAUNCHD_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...argv.map((a) => `    <string>${xml(a)}</string>`),
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${xml(opts.logFile)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xml(opts.logFile)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * The user's GUI domain when it has one (the box user auto-logs in, and its
 * services then share the desktop session: simulators, the keychain), else the
 * background `user/<uid>` domain.
 */
async function launchdDomain(run: CommandRunner, uid: number): Promise<string> {
  return (await run('launchctl', ['print', `gui/${String(uid)}`])) === 0
    ? `gui/${String(uid)}`
    : `user/${String(uid)}`;
}

/** The domain the ctl job is loaded in, or null when it is not loaded. */
async function loadedDomain(run: CommandRunner, uid: number): Promise<string | null> {
  for (const domain of [`gui/${String(uid)}`, `user/${String(uid)}`]) {
    if ((await run('launchctl', ['print', `${domain}/${CTL_LAUNCHD_LABEL}`])) === 0) return domain;
  }
  return null;
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface LaunchOptions {
  /** The detached spawn: Linux's way, and darwin's when launchd refuses the job. */
  detached: () => void;
  logFile: string;
  log?: (line: string) => void;
  platform?: NodeJS.Platform;
  run?: CommandRunner;
  /** darwin: the daemon's argv. Default: this node and this ctl script. */
  program?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  uid?: number;
  writeFile?: (path: string, body: string, mode: number) => void;
  /** Between bootstrap retries: a bootout still in flight fails the next bootstrap. */
  retryDelayMs?: number;
}

const writeWithMode = (path: string, body: string, mode: number): void => {
  const fd = openSync(path, 'w', mode);
  try {
    // open's mode applies only to a new file: set it before the secrets land.
    fchmodSync(fd, mode);
    writeSync(fd, body);
  } finally {
    closeSync(fd);
  }
};

/**
 * Start the daemon for `bootstrap`. Answers how it was started.
 */
export async function launchCtlDaemon(opts: LaunchOptions): Promise<'launchd' | 'detached'> {
  if ((opts.platform ?? process.platform) !== 'darwin') {
    opts.detached();
    return 'detached';
  }
  const run = opts.run ?? runQuiet;
  const write = opts.writeFile ?? writeWithMode;
  const uid = opts.uid ?? process.getuid?.() ?? 0;
  const program = opts.program ?? [
    process.execPath,
    // launchd runs the job from `/`: a relative script path would not resolve.
    resolve(process.argv[1] ?? '/usr/local/bin/agentbox-ctl'),
    'daemon',
  ];
  try {
    write(CTL_DAEMON_ENV_FILE, daemonEnvFile(opts.env ?? process.env), 0o600);
    write(
      CTL_LAUNCHD_PLIST,
      ctlLaunchdPlist({ program, envFile: CTL_DAEMON_ENV_FILE, logFile: opts.logFile }),
      0o644,
    );
    // A job left loaded by an earlier bootstrap would keep its old plist.
    const stale = await loadedDomain(run, uid);
    if (stale) await run('launchctl', ['bootout', `${stale}/${CTL_LAUNCHD_LABEL}`]);
    const domain = await launchdDomain(run, uid);
    for (let attempt = 0; attempt < 5; attempt++) {
      if ((await run('launchctl', ['bootstrap', domain, CTL_LAUNCHD_PLIST])) === 0) {
        opts.log?.(`ctl daemon is launchd job ${domain}/${CTL_LAUNCHD_LABEL}`);
        return 'launchd';
      }
      await delay(opts.retryDelayMs ?? 300);
    }
    opts.log?.('launchctl bootstrap failed; starting the ctl daemon detached');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    opts.log?.(`launchd job not written (${msg}); starting the ctl daemon detached`);
  }
  opts.detached();
  return 'detached';
}

/**
 * Bring a dead daemon back for the client. On darwin, when bootstrap loaded the
 * launchd job, start that job now rather than spawning a second daemon beside
 * the one launchd is about to restart; otherwise the detached spawn.
 */
export async function reviveCtlDaemon(
  opts: Pick<LaunchOptions, 'detached' | 'platform' | 'run' | 'uid'>,
): Promise<'launchd' | 'detached'> {
  if ((opts.platform ?? process.platform) === 'darwin') {
    const run = opts.run ?? runQuiet;
    const domain = await loadedDomain(run, opts.uid ?? process.getuid?.() ?? 0);
    if (domain && (await run('launchctl', ['kickstart', `${domain}/${CTL_LAUNCHD_LABEL}`])) === 0) {
      return 'launchd';
    }
  }
  opts.detached();
  return 'detached';
}
