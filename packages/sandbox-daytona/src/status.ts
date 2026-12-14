/**
 * Read-only status helpers for `agentbox prepare` (no-args mode). Surfaces
 * the agentbox-owned base images on the configured Daytona project so the user
 * can see at a glance what's already prepared and what isn't.
 *
 * Daytona v2 state is images only: built by `agentbox prepare --provider
 * daytona` (and checkpoints), listed filtered to `agentbox*`. The `snapshots`
 * field keeps its v0-era name for the callers; v2 boxes use no volumes, so
 * `volumes` is always empty.
 *
 * All calls swallow auth/network errors and return an empty section — the
 * status command must work for users who don't have Daytona configured.
 */

import { ensureDaytonaEnvLoaded } from './env-loader.js';
import { getClient } from './backend.js';

export interface DaytonaSnapshotSummary {
  name: string;
  state?: string;
  /** Image size in GB, as reported by Daytona (may be undefined while building). */
  sizeGb?: number;
  createdAt?: string;
  errorReason?: string;
}

export interface DaytonaVolumeSummary {
  name: string;
  id: string;
  state?: string;
  createdAt?: string;
  lastUsedAt?: string;
}

export interface DaytonaStatus {
  /** True when Daytona credentials are present + the SDK could connect. */
  configured: boolean;
  /** Images whose name starts with `agentbox` (case-insensitive). */
  snapshots: DaytonaSnapshotSummary[];
  /** Always empty on Daytona v2. */
  volumes: DaytonaVolumeSummary[];
  /** Non-fatal explanation when `configured` is false. */
  reason?: string;
}

function isAgentboxName(name: unknown): boolean {
  return typeof name === 'string' && name.toLowerCase().startsWith('agentbox');
}

/**
 * Upper bound on a status list call. This is a *diagnostic* read — a hung API
 * must degrade to "couldn't list" rather than stall the caller. `doctor` in
 * particular prints no spinner, so an unbounded await just looks like a freeze.
 * Mirrors the bound the cloud-state probes already use host-side.
 */
const STATUS_PROBE_TIMEOUT_MS = 8000;

function withStatusTimeout<T>(p: Promise<T>, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error(`${what} timed out after ${String(STATUS_PROBE_TIMEOUT_MS)}ms`)),
      STATUS_PROBE_TIMEOUT_MS,
    );
    // The SDK call keeps running; we just stop waiting on it. unref so a pending
    // timer can't hold the process open after the CLI is done.
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/**
 * Are Daytona credentials present? Credential-only: constructs the SDK client
 * (which throws when no key/JWT is configured) and makes **no network call**.
 *
 * This is what `configured` in {@link DaytonaStatus} has always meant — the
 * status helper sets it as soon as the client is built, before any list. Callers
 * that only want that answer (the install wizard's provider picker, doctor's
 * "credentials" row) should ask here rather than pay for two API round-trips.
 */
export function hasDaytonaCredentials(): { configured: boolean; reason?: string } {
  try {
    ensureDaytonaEnvLoaded();
    getClient();
    return { configured: true };
  } catch (err) {
    return {
      configured: false,
      reason: err instanceof Error ? err.message.split('\n')[0] : String(err),
    };
  }
}

/**
 * Collect a read-only summary of agentbox-owned images on the Daytona project. Never throws — failure paths return `configured: false` with
 * a one-line reason.
 *
 * Only reaches the network when credentials are present: with no key `getClient()`
 * throws and we return `configured: false` before any request — so an unconfigured
 * machine pays nothing.
 */
export async function getDaytonaStatus(): Promise<DaytonaStatus> {
  try {
    ensureDaytonaEnvLoaded();
  } catch (err) {
    return {
      configured: false,
      snapshots: [],
      volumes: [],
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  let client;
  try {
    client = getClient();
  } catch (err) {
    return {
      configured: false,
      snapshots: [],
      volumes: [],
      reason: err instanceof Error ? err.message.split('\n')[0] : String(err),
    };
  }

  const snapshots: DaytonaSnapshotSummary[] = [];
  const volumes: DaytonaVolumeSummary[] = [];
  const reasons: string[] = [];

  // Both lists are independent round-trips; issue them together rather than
  // back to back. Each is bounded — an unreachable/slow Daytona must degrade to
  // "couldn't list" rather than hang `doctor` (which has no spinner at all, so a
  // stall just looks like a freeze).
  const listSnapshots = async (): Promise<void> => {
    try {
      // Every page: the project's images include checkpoints and others' images.
      const all = await withStatusTimeout(
        (async () => {
          const out = [];
          for await (const img of client.images.iter()) out.push(img);
          return out;
        })(),
        'image list',
      );
      for (const img of all) {
        if (!isAgentboxName(img.name)) continue;
        snapshots.push({
          name: img.name as string,
          state: img.status,
          sizeGb: typeof img.bytes === 'number' ? Math.round(img.bytes / 1e8) / 10 : undefined,
          createdAt: img.createdAt,
          errorReason: img.error,
        });
      }
    } catch (err) {
      reasons.push(
        `image list failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`,
      );
    }
  };

  await listSnapshots();
  const reason = reasons.length > 0 ? reasons.join('; ') : undefined;

  return {
    configured: true,
    snapshots: snapshots.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')),
    volumes: volumes.sort((a, b) => a.name.localeCompare(b.name)),
    reason,
  };
}
