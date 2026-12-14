/**
 * Vercel `CloudBackend` — maps the provider-neutral cloud primitives onto
 * `@vercel/sandbox` v2 (Firecracker microVMs + snapshots). Composed into a full
 * `Provider` by `@agentbox/sandbox-cloud`'s `createCloudProvider`.
 *
 * Platform shape this backend is built around (see docs/cloud-providers.md):
 *   - No custom image — sandboxes boot from a Vercel snapshot baked once by
 *     `agentbox prepare --provider vercel`. `provision` always needs a snapshot
 *     id (the prepared base, or a cloud-checkpoint snapshot).
 *   - No SSH — `attachArgv` is intentionally omitted; the provider overrides
 *     `buildAttach` with a Vercel-SDK-streaming helper instead.
 *   - No nested containers — dockerd is disabled at the provider level.
 *   - Persistent sandboxes auto-snapshot on stop and auto-resume on the next
 *     `Sandbox.get({ resume: true })`, which is how pause/resume map cleanly.
 *   - The sandbox's native user is `vercel-sandbox`; agentbox standardizes on
 *     `vscode` (uid 1000), created by provision.sh. So `exec` drops privileges
 *     to `vscode` (root → `sudo -u vscode`) unless the caller asks for root,
 *     and `uploadFile` chowns to uid 1000 after the SDK writes as
 *     `vercel-sandbox`.
 *   - Max 4 exposed ports: we use 80 (WebProxy), 6080 (noVNC), 8788 (relay/ctl
 *     bridge). One slot is left free for a future per-service expose.
 */

import { readFile } from 'node:fs/promises';
import type {
  CloudBackend,
  CloudExecOptions,
  CloudExecResult,
  CloudFileEntry,
  CloudHandle,
  CloudPreviewUrl,
  CloudProvisionRequest,
  CloudSandboxSummary,
  CloudState,
} from '@agentbox/core';
import type { NetworkPolicy } from '@vercel/sandbox';
import {
  ensureFreshCredentials,
  resolveCredentials,
  Sandbox,
  Snapshot,
  type SandboxType,
} from './sdk.js';
import {
  listAllCloudCheckpoints,
  parseSwapSpec,
  runSwapOverExec,
  swapReactivateCommand,
  swapSetupCommand,
} from '@agentbox/sandbox-cloud';
import { agentSetArg, normalizeAgentSet } from '@agentbox/sandbox-core';
import { withVercelRetry } from './retry.js';
import {
  preparedEntryFor,
  readPreparedState,
  sharedSnapshotIds,
  type PreparedVercelState,
} from './prepared-state.js';

/** Sentinel image ref the cloud-provider hands us when no --image was passed. */
export const DEFAULT_BOX_IMAGE_REF = 'agentbox/box:dev';

/** Box user agentbox standardizes on. provision.sh creates it (uid auto-assigned —
 * the Vercel default user may already hold 1000, and there are no bind mounts so
 * the exact uid is irrelevant). chown targets it by name, not number. */
const BOX_USER = 'vscode';
const BOX_OWNER = 'vscode:vscode';

/**
 * Base ports exposed at create. Vercel REJECTS privileged ports (<1024) with a
 * 400, so we cannot expose the scaffold's WebProxy on :80. Instead the in-box
 * WebProxy binds 8080 (set via `webProxyPort` → AGENTBOX_WEB_PROXY_PORT) and we
 * expose 8080 here so `sandbox.domain(8080)` routes to it → the in-box `expose:`
 * service. Ports are fixed at create (update can't add a routable port to a
 * running sandbox — verified), so 8080 must be in this base set. The other two
 * base ports are 6080 (noVNC) and 8788 (the relay/ctl bridge the host poller
 * reaches via `sandbox.domain(8788)`). Remaining slots (up to VERCEL_MAX_PORTS)
 * are filled at create from `agentbox.yaml` `expose:` ports (see buildExposedPorts).
 */
export const VERCEL_EXPOSED_PORTS = [8080, 6080, 8788] as const;

/** Vercel's hard per-sandbox exposed-port cap. */
export const VERCEL_MAX_PORTS = 4;

/**
 * Merge requested `expose:` service ports into the base set: drop privileged
 * (<1024 — Vercel 400s) and out-of-range ports + dupes, preserve order, and cap
 * at Vercel's 4-port limit. A preview URL only routes to a port declared here at
 * create time, so this is what makes `services.*.expose` reachable on Vercel.
 */
export function buildExposedPorts(extra: readonly number[] | undefined): number[] {
  const ports = [...VERCEL_EXPOSED_PORTS] as number[];
  const seen = new Set<number>(ports);
  for (const p of extra ?? []) {
    if (ports.length >= VERCEL_MAX_PORTS) break;
    if (Number.isInteger(p) && p >= 1024 && p < 65_536 && !seen.has(p)) {
      ports.push(p);
      seen.add(p);
    }
  }
  return ports;
}

/**
 * Parse the `box.vercelNetworkPolicy` config string into a Vercel
 * `NetworkPolicy`. `''`/unset → undefined (SDK default = allow-all). The
 * literals `allow-all` / `deny-all` pass through; anything else is treated as a
 * comma-separated domain allowlist `{ allow: [...] }` (everything else denied).
 */
export function parseNetworkPolicy(raw: string | undefined): NetworkPolicy | undefined {
  const v = (raw ?? '').trim();
  if (v === '') return undefined;
  if (v === 'allow-all' || v === 'deny-all') return v;
  const allow = v
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return allow.length > 0 ? { allow } : undefined;
}

/** vCPU counts Vercel accepts; anything else fails `Sandbox.create` with a 400. */
const VERCEL_VCPUS = [1, 2, 4, 8] as const;
/** vCPUs a sandbox gets when no `--size` is given. */
export const VERCEL_DEFAULT_VCPUS = 2;
export type VercelVcpus = (typeof VERCEL_VCPUS)[number];

/**
 * Parse the generic `--size` / `box.size<Vercel>` spec into a vCPU count.
 * Empty/unset → undefined (caller falls back to the default). A non-empty spec
 * that isn't one of the accepted counts throws — better a local error than a
 * billable 400 from `Sandbox.create`.
 */
export function parseVercelVcpus(spec: string | undefined): VercelVcpus | undefined {
  const v = (spec ?? '').trim();
  if (v === '') return undefined;
  const n = Number(v);
  const match = VERCEL_VCPUS.find((c) => c === n);
  if (match === undefined) {
    throw new Error(
      `invalid vercel size ${JSON.stringify(v)}: expected a vCPU count (${VERCEL_VCPUS.join(', ')}). ` +
        'Vercel couples RAM at 2048 MB/vCPU. This often means a generic `box.size` meant for ' +
        'another provider reached vercel: set a vercel-specific size with ' +
        '`agentbox config set box.sizeVercel 4` (or `--size 4`), or clear the generic one with ' +
        '`agentbox config unset box.size`.',
    );
  }
  return match;
}

/**
 * Default per-session timeout. 45 min is the Hobby ceiling, so it's safe across
 * all plans; persistent mode makes a hit transparent (the VM auto-snapshots and
 * auto-resumes on the next SDK call). Pro/Enterprise users who want a longer
 * single session can rely on `extendTimeout` / future config.
 */
const DEFAULT_TIMEOUT_MS = 45 * 60_000;

/**
 * Per-box snapshot retention. Keep one auto-snapshot, never expiring, so a
 * paused box can always resume; `destroy` purges a box's own snapshot explicitly.
 *
 * `deleteEvicted: false` is load-bearing, NOT a tweak. A box boots from a shared
 * snapshot (the prepared base, or a `setup` checkpoint), and Vercel reports that
 * source as the box's `currentSnapshotId` until it takes its first auto-snapshot
 * — i.e. the source is the first member of this box's retention window. With
 * `deleteEvicted: true`, the box's first stop/snapshot evicts the source and
 * DELETES it, nuking the shared base/checkpoint every other box depends on, so
 * every later `create` 410s with "Snapshot expired or deleted." (Same hazard the
 * `destroy` guard already dodges, but eviction is automatic and bypasses it.)
 * `false` keeps evicted snapshots around (they fall back to `snapshotExpiration`,
 * which we pin to 0 = never at create) — trading a little snapshot accumulation
 * for never deleting a snapshot another box boots from.
 */
const KEEP_LAST_SNAPSHOTS = { count: 1, expiration: 0, deleteEvicted: false } as const;

/**
 * Which snapshot a box should boot from: an explicit cloud-checkpoint snapshot
 * wins, else the per-agent variant baked for exactly this agent set, else the
 * agentless base.
 *
 * The base fallback is NOT a failure path. After a base-only `prepare` -- the
 * documented first-run flow -- no variant exists yet, and the box must still
 * boot: `ensureAgentInstalled` puts the agent in at create. Throwing here
 * instead breaks every create for a new user, and a live test never sees it once
 * a variant exists.
 */
export function resolveVercelSnapshot(
  prepared: PreparedVercelState,
  req: Pick<CloudProvisionRequest, 'snapshot' | 'agents'>,
): string | undefined {
  if (req.snapshot !== undefined) return req.snapshot;
  const variant = preparedEntryFor(prepared, agentSetArg(normalizeAgentSet(req.agents)));
  return variant?.snapshotId ?? prepared.base?.snapshotId;
}

/**
 * Snapshot ids claimed by a cloud checkpoint manifest.
 *
 * A Vercel snapshot carries no name, label or tag (the SDK's `createSnapshot`
 * takes only `{sessionId, expiration}`), so there is no server-side way to ask
 * "is this shared?" -- local state is the only source of truth.
 *
 * Best-effort by design: an unreadable checkpoint store must not block a
 * destroy, and the prepared-state ids still apply.
 */
export async function checkpointSnapshotIds(): Promise<Set<string>> {
  const ids = new Set<string>();
  try {
    for (const group of await listAllCloudCheckpoints('vercel')) {
      for (const item of group.items) {
        if (item.manifest.snapshotName) ids.add(item.manifest.snapshotName);
      }
    }
  } catch {
    // Unreadable checkpoint store: the prepared-state ids still apply.
  }
  return ids;
}

function creds(): Partial<{ token: string; teamId: string; projectId: string }> {
  return resolveCredentials();
}

/** Single-quote a string for safe embedding inside a `bash -lc '<…>'`. */
function shq(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

async function getSandbox(id: string): Promise<SandboxType> {
  // resume:false — plain handle resolution; lifecycle methods opt into resume.
  return Sandbox.get({ name: id, resume: false, ...creds() });
}

async function maybeGetSandbox(id: string): Promise<SandboxType | null> {
  try {
    return await getSandbox(id);
  } catch {
    return null;
  }
}

/**
 * Map Vercel's session status onto our 4-value `CloudState`. Transitional
 * states report as 'running' so callers don't ping-pong; 'stopped' maps to
 * 'paused' because a persistent sandbox keeps an auto-snapshot and resumes on
 * the next call (our pause semantics). 'aborted'/'failed' → 'missing'.
 */
function mapState(s: string | undefined): CloudState {
  switch (s) {
    case 'running':
      return 'running';
    case 'pending':
    case 'stopping':
    case 'snapshotting':
      return 'running';
    case 'stopped':
      return 'paused';
    case 'aborted':
    case 'failed':
    default:
      return 'missing';
  }
}

/**
 * Build a `runCommand` invocation that runs `cmd` (already a shell string) as
 * the box user (`vscode`) by default, or as root when requested. Always starts
 * the SDK command as root (`sudo: true`) so the inner `sudo -u vscode` is
 * reliably passwordless, then drops privileges. cwd + env are applied inside
 * the dropped shell so they land in the right user/home context.
 */
function buildRunCommand(
  cmd: string,
  opts?: CloudExecOptions,
): { cmd: string; args: string[]; sudo: boolean } {
  const prelude: string[] = [];
  if (opts?.cwd) prelude.push(`cd ${shq(opts.cwd)}`);
  for (const [k, v] of Object.entries(opts?.env ?? {})) {
    // The value is shell-quoted, but the key is interpolated bare into a
    // `bash -lc` string that runs as root — reject anything that isn't a POSIX
    // env-var name so a key like `x;rm -rf /` can't inject a command.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`vercel exec: invalid env var name ${JSON.stringify(k)}`);
    }
    prelude.push(`export ${k}=${shq(v)}`);
  }
  const inner = [...prelude, cmd].join('\n');
  const user = opts?.user ?? BOX_USER;
  if (user === 'root') {
    return { cmd: 'bash', args: ['-lc', inner], sudo: true };
  }
  return {
    cmd: 'bash',
    args: ['-lc', `sudo -u ${user} -H bash -lc ${shq(inner)}`],
    sudo: true,
  };
}

/** Exec options for the swap step: root, bounded, one try (it is best-effort). */
export const VERCEL_SWAP_EXEC = {
  user: 'root',
  attemptTimeoutMs: 120_000,
  noRetry: true,
} as const;

export const vercelBackend: CloudBackend = {
  name: 'vercel',

  // Vercel rejects privileged ports (<1024) and can't add a routable port to a
  // running sandbox (update registers a route that 502s — verified). So the
  // in-box WebProxy binds 8080 (exposed at create via VERCEL_EXPOSED_PORTS) and
  // `agentbox url` resolves sandbox.domain(8080) → WebProxy → the in-box service.
  webProxyPort: 8080,
  // See CloudBackend.stageFilesAsRoot: vercel's `sudo -u vscode -H bash -lc`
  // wrapper re-parses the carry script and mangles its `$(...)`/`while`.
  stageFilesAsRoot: true,

  async provision(req: CloudProvisionRequest): Promise<CloudHandle> {
    await ensureFreshCredentials();
    // Resolve the snapshot to boot from: an explicit cloud-checkpoint snapshot
    // (req.snapshot) wins, else the prepared base. Vercel can't build from a
    // Dockerfile, so there is no image fallback — fail loud with the fix.
    const snapshotId = resolveVercelSnapshot(readPreparedState(), req);
    if (!snapshotId) {
      throw new Error(
        'no Vercel base snapshot found.\n' +
          'Run `agentbox prepare --provider vercel` first — Vercel cannot build images ' +
          'from a Dockerfile, so the base snapshot is a one-time prerequisite.',
      );
    }
    const networkPolicy = parseNetworkPolicy(req.networkPolicy);
    // Validate `box.swap` before anything billable exists.
    const swap = parseSwapSpec(req.swap);
    // Validate before Sandbox.create: an unsupported vCPU count is a billable
    // 400 round-trip, and the generic `box.size` may hold another provider's
    // spec entirely (e.g. hetzner's `cx33`).
    const vcpus = parseVercelVcpus(req.size);
    // No-retry: Sandbox.create is billable and non-idempotent — a timeout after
    // the request reached the origin could leave a duplicate sandbox we can't
    // reference for cleanup.
    const handle = await withVercelRetry(
      { method: 'provision', retryOnAmbiguous: false, attemptTimeoutMs: 900_000, backoffMs: [] },
      async () => {
        const sb = await Sandbox.create({
          name: req.name,
          source: { type: 'snapshot', snapshotId },
          resources: { vcpus: vcpus ?? VERCEL_DEFAULT_VCPUS },
          ports: buildExposedPorts(req.exposePorts),
          timeout: req.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          env: req.env,
          tags: { agentbox: 'true', 'agentbox.name': req.name },
          persistent: true,
          // Pin the sandbox-default expiration to never. Evicted snapshots (see
          // KEEP_LAST_SNAPSHOTS) fall back to this, so the shared base/checkpoint
          // a box boots from is never re-stamped with a finite expiry on eviction.
          snapshotExpiration: 0,
          keepLastSnapshots: { ...KEEP_LAST_SNAPSHOTS },
          ...(networkPolicy ? { networkPolicy } : {}),
          ...creds(),
        });
        return { sandboxId: sb.name, landedSize: String(vcpus ?? VERCEL_DEFAULT_VCPUS) };
      },
    );
    // A Vercel microVM has ~4 GB and no swap, and the box's own boot tasks (an
    // `agentbox.yaml` install + build) can exhaust it, as they OOM-killed the
    // ctl daemon on e2b. `swapon` works in the microVM (measured 2026-11-28),
    // and there is no cloud-init, so run the shared swap script over exec
    // before `createCloudProvider` kicks the bootstrap that starts those tasks.
    await runSwapOverExec(
      (cmd) => vercelBackend.exec(handle, cmd, VERCEL_SWAP_EXEC),
      swapSetupCommand(swap),
      req.onLog ?? (() => {}),
      'vercel',
    );
    // Agent credentials are seeded by `createCloudProvider`'s unified
    // post-provision step (`seedAgentVolumesIfFresh`) via `uploadFile` + `exec`
    // — the symlinks baked into provision.sh route ~/.claude/.credentials.json
    // etc. through to `~/.agentbox-creds/<agent>/`.
    return handle;
  },

  async get(sandboxId: string): Promise<CloudHandle | null> {
    await ensureFreshCredentials();
    return withVercelRetry({ method: 'get', retryOnAmbiguous: true }, async () => {
      const sb = await maybeGetSandbox(sandboxId);
      return sb ? { sandboxId: sb.name } : null;
    });
  },

  async list(): Promise<CloudSandboxSummary[]> {
    await ensureFreshCredentials();
    return withVercelRetry({ method: 'list', retryOnAmbiguous: true }, async () => {
      const page = await Sandbox.list({ ...creds() });
      const items = await page.toArray();
      return items
        .filter((sb) => sb.tags?.['agentbox'] === 'true')
        .map((sb): CloudSandboxSummary => {
          const summary: CloudSandboxSummary = { sandboxId: sb.name };
          const friendly = sb.tags?.['agentbox.name'] ?? sb.name;
          if (friendly) summary.name = friendly;
          if (typeof sb.createdAt === 'number') {
            summary.createdAt = new Date(sb.createdAt).toISOString();
          }
          summary.state = mapState(sb.status);
          return summary;
        });
    });
  },

  async start(h: CloudHandle): Promise<void> {
    await ensureFreshCredentials();
    await withVercelRetry(
      { method: 'start', retryOnAmbiguous: true, attemptTimeoutMs: 120_000 },
      async () => {
        // resume:true auto-resumes a persistent sandbox from its current snapshot.
        await Sandbox.get({ name: h.sandboxId, resume: true, ...creds() });
      },
    );
    // A stop snapshots the filesystem and shuts the VM down, so the swapfile
    // survives but is no longer active. Re-activate it (with the mode recorded
    // at create) before the resume bootstrap kick relaunches ctl's tasks.
    await runSwapOverExec(
      (cmd) => vercelBackend.exec(h, cmd, VERCEL_SWAP_EXEC),
      swapReactivateCommand(),
      () => {},
      'vercel',
    );
  },

  async stop(h: CloudHandle): Promise<void> {
    await ensureFreshCredentials();
    await withVercelRetry(
      { method: 'stop', retryOnAmbiguous: true, attemptTimeoutMs: 120_000 },
      async () => {
        const sb = await getSandbox(h.sandboxId);
        // For a persistent sandbox this captures an auto-snapshot and shuts the
        // VM down — resume happens lazily on the next Sandbox.get.
        await sb.stop();
      },
    );
  },

  // pause == stop on Vercel (the auto-snapshot IS the cold-storage state).
  async pause(h: CloudHandle): Promise<void> {
    await this.stop(h);
  },

  async resume(h: CloudHandle): Promise<void> {
    await this.start(h);
  },

  // The auto-snapshot keeps the filesystem only: a stop (or a session lapse)
  // ends every process in the box.
  pauseKeepsProcesses(): boolean {
    return false;
  },

  async destroy(h: CloudHandle): Promise<void> {
    await ensureFreshCredentials();
    await withVercelRetry(
      { method: 'destroy', retryOnAmbiguous: true, attemptTimeoutMs: 120_000 },
      async () => {
        const sb = await maybeGetSandbox(h.sandboxId);
        if (!sb) return; // already gone — destroy is idempotent
        // Purge only a snapshot THIS box created (its own stop-time auto-
        // snapshot), never a SHARED one it booted from. A fresh box has
        // currentSnapshotId === sourceSnapshotId, but that equality is the weaker
        // half of the guard: `sourceSnapshotId` is session-scoped
        // (`currentSession().sourceSnapshotId`) while `currentSnapshotId` is
        // sandbox-scoped and sticky, so on a resumed or re-fetched session the
        // source can be absent while current still points at the shared snapshot.
        // The explicit id set is what actually protects it -- and it must cover
        // every shared tier, not just the base: per-agent variants and cloud
        // checkpoints are equally shared, and deleting one 410s every box that
        // boots from it.
        const snapId = sb.currentSnapshotId;
        const source = sb.sourceSnapshotId;
        // Checked cheapest-first, and the expensive check runs ONLY when we
        // would otherwise delete. Walking every project's checkpoint manifests
        // on every destroy put a filesystem sweep (and a cold package load) on a
        // hot user-facing path; here it runs only in the rare case that matters.
        let ownSnapshot = snapId !== undefined && snapId !== source;
        if (ownSnapshot && sharedSnapshotIds(readPreparedState()).has(snapId!)) {
          ownSnapshot = false;
        }
        if (ownSnapshot && (await checkpointSnapshotIds()).has(snapId!)) {
          ownSnapshot = false;
        }
        await sb.delete();
        if (ownSnapshot) {
          try {
            const snap = await Snapshot.get({ snapshotId: snapId!, ...creds() });
            await snap.delete();
          } catch {
            // best-effort: a snapshot already gone is fine; the user can clean
            // stragglers from the Vercel dashboard.
          }
        }
      },
    );
  },

  async state(h: CloudHandle): Promise<CloudState> {
    await ensureFreshCredentials();
    return withVercelRetry({ method: 'state', retryOnAmbiguous: true }, async () => {
      const sb = await maybeGetSandbox(h.sandboxId);
      if (!sb) return 'missing';
      return mapState(sb.status);
    });
  },

  async exec(h: CloudHandle, cmd: string, opts?: CloudExecOptions): Promise<CloudExecResult> {
    await ensureFreshCredentials();
    return withVercelRetry(
      {
        method: 'exec',
        retryOnAmbiguous: opts?.noRetry ? false : true,
        attemptTimeoutMs: opts?.attemptTimeoutMs ?? 120_000,
        backoffMs: opts?.noRetry ? [] : undefined,
      },
      async () => {
        const sb = await getSandbox(h.sandboxId);
        const r = await sb.runCommand(buildRunCommand(cmd, opts));
        const [stdout, stderr] = await Promise.all([r.stdout(), r.stderr()]);
        return { exitCode: r.exitCode, stdout, stderr };
      },
    );
  },

  async uploadFile(h: CloudHandle, localPath: string, remotePath: string): Promise<void> {
    await ensureFreshCredentials();
    await withVercelRetry(
      { method: 'uploadFile', retryOnAmbiguous: true, attemptTimeoutMs: 300_000 },
      async () => {
        const content = await readFile(localPath);
        const sb = await getSandbox(h.sandboxId);
        await sb.writeFiles([{ path: remotePath, content }]);
        // writeFiles writes as `vercel-sandbox`; chown to the box user so the
        // scaffold's vscode-context reads/extractions succeed. Best-effort —
        // a chown failure on a world-readable /tmp staging file is harmless.
        try {
          await sb.runCommand({ cmd: 'chown', args: [BOX_OWNER, remotePath], sudo: true });
        } catch {
          // ignore — file is at least present and readable
        }
      },
    );
  },

  async downloadFile(h: CloudHandle, remotePath: string, localPath: string): Promise<void> {
    await ensureFreshCredentials();
    await withVercelRetry(
      { method: 'downloadFile', retryOnAmbiguous: true, attemptTimeoutMs: 300_000 },
      async () => {
        const sb = await getSandbox(h.sandboxId);
        const written = await sb.downloadFile(
          { path: remotePath },
          { path: localPath },
          { mkdirRecursive: true },
        );
        if (written === null) {
          throw new Error(`vercel downloadFile: source not found: ${remotePath}`);
        }
      },
    );
  },

  async listFiles(h: CloudHandle, remoteDir: string): Promise<CloudFileEntry[]> {
    await ensureFreshCredentials();
    return withVercelRetry({ method: 'listFiles', retryOnAmbiguous: true }, async () => {
      const sb = await getSandbox(h.sandboxId);
      const entries = await sb.fs.readdir(remoteDir, { withFileTypes: true });
      return entries.map((e) => ({ name: e.name, isDir: e.isDirectory() }));
    });
  },

  async previewUrl(h: CloudHandle, port: number): Promise<CloudPreviewUrl> {
    await ensureFreshCredentials();
    return withVercelRetry({ method: 'previewUrl', retryOnAmbiguous: true }, async () => {
      const sb = await getSandbox(h.sandboxId);
      // sb.domain(port) is a public HTTPS URL (no header token needed).
      return { url: sb.domain(port), token: undefined };
    });
  },

  // Fewer params than the interface's (h, port, expiresInSeconds) is fine —
  // Vercel sandbox domains are already public + browser-usable, so the signed
  // URL is just the standard one (the TTL is governed by the sandbox session
  // lifetime, not a per-URL signature, so the expiry arg is irrelevant here).
  async signedPreviewUrl(h: CloudHandle, port: number): Promise<CloudPreviewUrl> {
    return this.previewUrl(h, port);
  },

  // Vercel `extendTimeout` is ADDITIVE (adds to the current deadline) and the
  // remaining time isn't readable, so the host passes its tracked deadline and
  // we extend by the delta to land the death-time at `target`. The host only
  // calls when target > current, so this never shortens. A plan-cap rejection
  // bubbles to the keepalive loop's catch (it lets the box lapse at the cap).
  async renewTimeout(
    h: CloudHandle,
    targetDeadlineEpochMs: number,
    currentDeadlineEpochMs: number,
  ): Promise<void> {
    const deltaMs = Math.max(0, targetDeadlineEpochMs - currentDeadlineEpochMs);
    if (deltaMs === 0) return;
    await ensureFreshCredentials();
    await withVercelRetry({ method: 'renewTimeout', retryOnAmbiguous: true }, async () => {
      const sb = await getSandbox(h.sandboxId);
      await sb.extendTimeout(deltaMs);
    });
  },

  async snapshotExists(snapshotName: string): Promise<boolean> {
    await ensureFreshCredentials();
    return withVercelRetry({ method: 'snapshotExists', retryOnAmbiguous: true }, async () => {
      try {
        const snap = await Snapshot.get({ snapshotId: snapshotName, ...creds() });
        // `Snapshot.get` resolves deleted/failed tombstones (status field) rather
        // than throwing, so "didn't throw" wrongly passes a dead snapshot. Only a
        // 'created' snapshot can actually boot a sandbox.
        return snap.status === 'created';
      } catch {
        return false;
      }
    });
  },

  // NOTE: no `createSnapshot`/`deleteSnapshot` here. Vercel snapshots are
  // addressed by an opaque id (not a caller-chosen name), which doesn't fit the
  // CloudBackend `createSnapshot(handle, name): void` contract — the provider
  // needs the id back to store it in the checkpoint manifest. The Vercel
  // provider therefore overrides the whole `checkpoint` capability in index.ts
  // using `snapshotVercelSandbox` / `deleteVercelSnapshot` below.
};

/**
 * Snapshot a running sandbox and return the resulting Vercel snapshot id.
 * `sb.snapshot()` stops the source sandbox as part of capture; persistent mode
 * resumes it on the next SDK call, so the box comes back automatically.
 */
export async function snapshotVercelSandbox(sandboxId: string): Promise<string> {
  await ensureFreshCredentials();
  return withVercelRetry(
    { method: 'createSnapshot', retryOnAmbiguous: false, attemptTimeoutMs: 900_000, backoffMs: [] },
    async () => {
      const sb = await getSandbox(sandboxId);
      const snap = await sb.snapshot({ expiration: 0 });
      return snap.snapshotId;
    },
  );
}

/**
 * Delete a Vercel snapshot by id. Idempotent — a missing snapshot is success.
 *
 * Refuses to delete the prepared base or a per-agent variant. This is the
 * `checkpoint rm` path, and a manifest that names a shared snapshot (a
 * hand-edited one, or a checkpoint captured straight off a freshly-booted box
 * whose `currentSnapshotId` is still its source) would otherwise take the base
 * out from under every other box. Deleting a checkpoint's own snapshot stays
 * allowed — that is the whole point of the command.
 */
export async function deleteVercelSnapshot(snapshotId: string): Promise<void> {
  if (sharedSnapshotIds(readPreparedState()).has(snapshotId)) {
    throw new Error(
      `refusing to delete Vercel snapshot ${snapshotId}: it is the prepared base or a baked ` +
        'per-agent snapshot that other boxes boot from. Re-bake with `agentbox prepare ' +
        '--provider vercel` instead.',
    );
  }
  await ensureFreshCredentials();
  await withVercelRetry({ method: 'deleteSnapshot', retryOnAmbiguous: true }, async () => {
    try {
      const snap = await Snapshot.get({ snapshotId, ...creds() });
      await snap.delete();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not.?found|404/i.test(msg)) return; // idempotent
      throw err;
    }
  });
}
