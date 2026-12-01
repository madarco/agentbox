// ── host "open in" launchers ──
// These re-shell the installed CLI (`agentbox open ...`), which owns the SSH
// alias / codex:// deep link / terminal-spawn / IDE-launch logic — the same
// pattern the relay uses for cp/checkpoint host actions (host-actions.ts). They
// launch host GUI apps, so they only work on a localhost hub on macOS.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hubProfile } from '../../../lib/auth-config';
import type { HubBackend, OpenTargets, OpenTargetsReport } from '../../../lib/boxes/backend-types';

const execFileAsync = promisify(execFile);

/** Whether this hub can launch host GUI apps: the user's own Mac, not a remote profile. */
export function canOpenInHostApps(): boolean {
  return hubProfile() === 'localhost' && process.platform === 'darwin';
}

// Cache the target probe: it spawns a `node` process (`open --targets`), and app
// installs change rarely, so a page load shouldn't re-spawn it every time.
const OPEN_TARGETS_TTL_MS = 60_000;
let openTargetsCache: { at: number; value: OpenTargetsReport } | null = null;

/** Probe installed host apps via the CLI's `open --targets --json` (cached). */
async function probeOpenTargets(): Promise<OpenTargetsReport | null> {
  const now = Date.now();
  if (openTargetsCache && now - openTargetsCache.at < OPEN_TARGETS_TTL_MS) {
    return openTargetsCache.value;
  }
  const entry = process.env['AGENTBOX_CLI_ENTRY'];
  if (!entry) return null;
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [entry, 'open', '--targets', '--json'],
      {
        timeout: 10_000,
      },
    );
    const value = JSON.parse(stdout) as OpenTargetsReport;
    openTargetsCache = { at: now, value };
    return value;
  } catch {
    return null;
  }
}

export const openTargetsBackend: Pick<HubBackend, 'openTargets'> = {
  async openTargets(): Promise<OpenTargets> {
    if (!canOpenInHostApps()) return { supported: false, targets: null };
    return { supported: true, targets: await probeOpenTargets() };
  },
};
