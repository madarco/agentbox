import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { E2E_HOME } from './env.js';
import type { Target } from './targets.js';

/** Apple Virtualization targets: guests run on this Mac, so they need an Apple silicon Mac. */
export function isVzTarget(t: Target): boolean {
  return t.provider === 'vz' || t.provider.startsWith('vz-');
}

/** VZ and Apple's licence allow two running macOS guests per Mac (plan §2). */
export const MACOS_VM_LIMIT = 2;

/** Same as the tray steps: UI that takes focus waits for a minute without input. */
const IDLE_BEFORE_UI_SECONDS = 60;

function sh(cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
}

function macosMajor(): number {
  return Number.parseInt(sh('sw_vers', ['-productVersion']).trim().split('.')[0] ?? '', 10) || 0;
}

/** The Mac's session lock, as the window server reports it (`CGSSessionScreenIsLocked`). */
export function screenLocked(): boolean {
  if (process.platform !== 'darwin') return false;
  return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(
    sh('ioreg', ['-n', 'Root', '-d1', '-a']),
  );
}

/** Seconds since the last keyboard or mouse input. */
export function userIdleSeconds(): number {
  const m = /"HIDIdleTime" = (\d+)/.exec(sh('ioreg', ['-c', 'IOHIDSystem', '-d4']));
  return m?.[1] ? Number(m[1]) / 1e9 : 0;
}

/**
 * Why a step must not open a VM window now, or undefined. A window takes keyboard
 * focus, so it waits for a locked screen or a minute without input, as the tray does.
 */
export function windowBusyReason(): string | undefined {
  if (screenLocked()) return undefined;
  const idle = userIdleSeconds();
  return idle >= IDLE_BEFORE_UI_SECONDS
    ? undefined
    : `the Mac's user was active ${String(Math.round(idle))}s ago; a VM window would take keyboard focus`;
}

/** A running `agentbox-vz` helper: `agentbox-vz-<hash> run <boxDir> [--cold]`. */
interface HelperProc {
  pid: number;
  dir: string;
}

function helperProcs(): HelperProc[] {
  const out: HelperProc[] = [];
  for (const line of sh('ps', ['-axo', 'pid=,command=']).split('\n')) {
    const m = /^\s*(\d+)\s+\S*agentbox-vz-[0-9a-f]+ run (\S+)/.exec(line);
    if (m?.[1] && m[2]) out.push({ pid: Number(m[1]), dir: m[2] });
  }
  return out;
}

function vmKind(dir: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(join(dir, 'vm.json'), 'utf8')) as { kind?: string }).kind;
  } catch {
    return undefined;
  }
}

const underE2eHome = (dir: string): boolean => resolve(dir).startsWith(`${resolve(E2E_HOME)}/`);

/**
 * macOS guests AgentBox runs outside the e2e home (the user's own vz-macos boxes or
 * bakes). They hold the Mac's two macOS slots just as e2e boxes do. Other apps' VMs
 * (UTM, Parallels) are invisible here; the provider's own limit message names them.
 */
export function macosVmsOutsideE2e(): string[] {
  return helperProcs()
    .filter((p) => !underE2eHome(p.dir) && vmKind(p.dir) === 'macos')
    .map((p) => p.dir);
}

/** Why a vz target cannot run on this host, or undefined. */
export function vzHostSkip(t: Target): string | undefined {
  if (!isVzTarget(t)) return undefined;
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    return `${t.id} runs only on an Apple silicon Mac (this host is ${process.platform}-${process.arch}); CI runners cannot run VZ guests`;
  if (t.provider === 'vz-macos') {
    const major = macosMajor();
    if (major < 27)
      return `vz-macos needs macOS 27 or later on the host (this Mac runs ${String(major) || 'an unknown version'})`;
    const others = macosVmsOutsideE2e();
    if (others.length >= MACOS_VM_LIMIT)
      return `this Mac already runs ${String(others.length)} macOS VMs outside the e2e home (${others.join(', ')}); macOS allows ${String(MACOS_VM_LIMIT)}, stop them first`;
  }
  return undefined;
}

/** Concurrent boxes a vz-macos target may hold now: the two slots minus the user's own macOS VMs. */
export function macosBoxBudget(max: number): number {
  return Math.max(1, Math.min(max, MACOS_VM_LIMIT - macosVmsOutsideE2e().length));
}

function waitGone(pid: number, ms: number): boolean {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    execFileSync('sleep', ['0.5']);
  }
  return false;
}

/**
 * Stop every VM helper whose box lives under the e2e home. A wiped home does not stop
 * a VM: its helper keeps running on unlinked files, holding memory and, for a macOS
 * guest, one of the Mac's two slots. SIGTERM stops the VM; SIGKILL after 30 s.
 */
export function stopE2eVzHelpers(): string[] {
  const stopped: string[] = [];
  for (const p of helperProcs().filter((x) => underE2eHome(x.dir))) {
    try {
      process.kill(p.pid, 'SIGTERM');
    } catch {
      continue;
    }
    if (!waitGone(p.pid, 30_000)) {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
    stopped.push(p.dir);
  }
  return stopped;
}

/**
 * A leaked vz box of this run: stop its helper (only if the pid file names an
 * `agentbox-vz` process) and delete its dir. Never touches anything outside the e2e home.
 */
export function removeVzBox(sandboxId: string): boolean {
  if (!/^[a-z0-9-]+$/.test(sandboxId)) return false;
  const dir = join(E2E_HOME, '.agentbox', 'vz', 'boxes', sandboxId);
  if (!underE2eHome(dir)) return false;
  const pidFile = join(dir, 'helper.pid');
  if (existsSync(pidFile)) {
    const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    if (pid > 0 && /agentbox-vz-/.test(sh('ps', ['-o', 'command=', '-p', String(pid)]))) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // gone
      }
      if (!waitGone(pid, 30_000)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // gone
        }
      }
    }
  }
  rmSync(dir, { recursive: true, force: true });
  return !existsSync(dir);
}

/** The box's lifecycle record (saves, restores, cold boots), written by the vz backend. */
export function vzLifecycleLog(sandboxId: string): string {
  const p = join(E2E_HOME, '.agentbox', 'vz', 'boxes', sandboxId, 'lifecycle.log');
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
}

/**
 * Download and build caches kept across runs: the Ubuntu image and Omarchy ISO
 * (`images`), the macOS IPSW (about 26 GB, `ipsw`) and the helper binaries built from
 * source (`bin`). Bases are kept only with `--reuse-bake`.
 */
export const VZ_CACHE_DIRS = ['images', 'ipsw', 'bin'] as const;
