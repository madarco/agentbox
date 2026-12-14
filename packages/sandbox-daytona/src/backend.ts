/**
 * Daytona `CloudBackend` over Daytona v2 (`@daytona/sdk` 2.x, the `.v2` client).
 * Lazy client + lazy sandbox handle resolution so importing this module costs
 * nothing until a daytona-tagged box does something.
 *
 * Every v2 Linux sandbox is a Firecracker VM. Boxes are created `persistent`,
 * which is what makes stop/start and pause/resume exist at all, and as the box
 * user, so exec and SSH land as `vscode` with no sudo wrapper. A pause keeps
 * memory: processes, dev servers and the agent session survive it.
 *
 * The measured facts this file relies on are in docs/plans/daytona-v2-plan.md
 * ("Phase 0 findings").
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Daytona, type DaytonaV2Client } from '@daytona/sdk';
import type { CreateSandboxOptions, Sandbox } from '@daytona/sdk/v2';
import { DAYTONA_DEFAULT_REGION } from '@agentbox/config';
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
import { agentSetArg, normalizeAgentSet, type PlacementCheck } from '@agentbox/sandbox-core';
import { looksLikeOwnBaseName, staleBasePinWarning } from '@agentbox/sandbox-cloud';
import { ensureDaytonaEnvLoaded } from './env-loader.js';
import { preparedEntryFor, readPreparedDaytonaState } from './prepared-state.js';
import { isDaytonaConflict, isDaytonaNotFound, withDaytonaRetry } from './retry.js';
import { queueImageDelete, retryPendingImageDeletes } from './pending-deletes.js';

/**
 * Thin shorthand for `withDaytonaRetry` with our defaults. Most methods are
 * idempotent and use `retryOnAmbiguous: true`; the few that aren't override.
 */
function retry<T>(
  method: string,
  fn: () => Promise<T>,
  opts: {
    attemptTimeoutMs?: number;
    retryOnAmbiguous?: boolean;
    /** When true, single-shot — no backoff list, no retries. */
    noRetry?: boolean;
  } = {},
): Promise<T> {
  return withDaytonaRetry(
    {
      method,
      retryOnAmbiguous: opts.retryOnAmbiguous ?? true,
      attemptTimeoutMs: opts.attemptTimeoutMs,
      backoffMs: opts.noRetry === true ? [] : undefined,
    },
    fn,
  );
}

/**
 * Sentinel image ref the cloud-provider hands to us when the user didn't pass
 * `--image`: boot the prepared base.
 */
export const DEFAULT_BOX_IMAGE_REF = 'agentbox/box:dev';

/**
 * `CloudHandle.sandboxClass` of every box this backend creates. The field is
 * the one per-box value the record, the relay registration and hub adoption
 * already carry, so it doubles as the platform marker: a Daytona record
 * without it was made on Daytona v0 (`container` / `linux-vm` / absent).
 */
export const DAYTONA_V2_CLASS = 'linux-v2';

/** The classes a Daytona v0 box was recorded with. */
const V0_CLASSES = new Set(['container', 'linux-vm']);

/**
 * True unless the handle names a box made on Daytona v0. An ABSENT class counts
 * as v2: several callers build a handle from the bare sandbox id (prune's
 * orphan sweep, `recover`, the keepalive loop), and refusing those would leave
 * v2 sandboxes undeletable. A v0 record always carried `container` or
 * `linux-vm` after classes existed; one from before that is too old to matter.
 */
export function isDaytonaV2Handle(h: Pick<CloudHandle, 'sandboxClass'>): boolean {
  return h.sandboxClass === undefined || !V0_CLASSES.has(h.sandboxClass);
}

/** What a user sees for any operation on a box created on Daytona v0. */
export function daytonaV0BoxMessage(sandboxId: string): string {
  return (
    `daytona: sandbox ${sandboxId} was created on Daytona v0, which this version of ` +
    `agentbox no longer drives. Delete it at https://app.daytona.io (it keeps billing ` +
    `while it runs there), then drop the local record with \`agentbox destroy <name>\`.`
  );
}

function assertV2(h: CloudHandle): void {
  if (!isDaytonaV2Handle(h)) throw new Error(daytonaV0BoxMessage(h.sandboxId));
}

/**
 * Default sandbox shape (cpu cores, GiB memory, GiB disk). Resources apply at
 * create on v2, so this is a per-box default, not a bake-time one. 20 GiB of
 * disk holds the box image plus a project's images in the in-box docker;
 * persistent disk costs $0.000108/GiB-h.
 */
export const DAYTONA_DEFAULT_RESOURCES = { cpu: 2, memory: 4, disk: 20 } as const;

/** Idle window a box gets when `box.daytonaTimeoutMs` is unset. */
export const DAYTONA_IDLE_STOP_MS = 25 * 60_000;

/**
 * The sandbox's wall-clock lifetime per start/resume, and what the keepalive
 * re-anchors it to while the agent works. 86400 is the Starter plan maximum: a
 * longer value is refused ("exceeds the organization's plan maximum"). Unset,
 * Daytona gives a persistent sandbox 300 s, then pauses it (both measured).
 */
export const DAYTONA_LIFETIME_SECONDS = 86_400;

/** The idle window a box is created with: the user's `box.daytonaTimeoutMs`, else 25 min. */
export function daytonaIdleStopMs(requested: number | undefined): number {
  if (typeof requested === 'number' && requested >= 0) return requested;
  return DAYTONA_IDLE_STOP_MS;
}

/**
 * The lifecycle policy every box is created with.
 *
 * The host pauses an idle box itself (the relay's preview polling counts as
 * activity, so Daytona's idle timer never runs out while the hub is up). The
 * idle timeout here is the backstop for a hub that is down: polling stops, and
 * Daytona pauses the box once the window passes, even under a working agent
 * (work inside the box is not activity to Daytona). A pause keeps memory, so
 * nothing is lost, and `wakeOnRequest` resumes the box on the next
 * authenticated request: the hub's own poll when it comes back, an SSH attach,
 * a preview link. The agent then carries on where it froze. The host stops a
 * box's poller before it pauses it, and a hub re-polls only boxes it re-registers
 * (create, start, resume, recover), so a box the host paused stays paused.
 */
export function daytonaLifecyclePolicy(idleStopMs: number): {
  timeoutSeconds: number;
  onTimeout: 'pause';
  idleExpirySeconds: number;
  onIdleTimeout?: 'pause';
  wakeOnRequest: true;
} {
  const idle =
    idleStopMs > 0
      ? {
          idleExpirySeconds: Math.max(60, Math.round(idleStopMs / 1000)),
          onIdleTimeout: 'pause' as const,
        }
      : // -1 = no idle timeout (the SDK's `DISABLED`).
        { idleExpirySeconds: -1 };
  return {
    timeoutSeconds: DAYTONA_LIFETIME_SECONDS,
    onTimeout: 'pause',
    ...idle,
    wakeOnRequest: true,
  };
}

/** The unprivileged user a box's work runs as, as on every other provider. */
export const BOX_USER = 'vscode';

let client: DaytonaV2Client | undefined;

/**
 * Why the configured credentials cannot work on v2, or null. A JWT needs a
 * project on v2; a v0 setup (`DAYTONA_JWT_TOKEN` + `DAYTONA_ORGANIZATION_ID`)
 * would otherwise fail later with an opaque auth error from the SDK.
 */
export function daytonaCredentialProblem(env: NodeJS.ProcessEnv): string | null {
  if (env.DAYTONA_API_KEY) return null;
  if (env.DAYTONA_JWT_TOKEN && !env.DAYTONA_PROJECT_ID) {
    return (
      'Daytona v2 needs DAYTONA_PROJECT_ID with a JWT (DAYTONA_ORGANIZATION_ID was the v0 ' +
      'companion). Run `agentbox daytona login` again, or use an API key.'
    );
  }
  return null;
}

export function getClient(): DaytonaV2Client {
  if (client) return client;
  // Pull DAYTONA_* keys from `~/.agentbox/secrets.env` into process.env first:
  // the SDK reads DAYTONA_API_KEY (or DAYTONA_JWT_TOKEN + DAYTONA_PROJECT_ID)
  // from there. The v2 client checks nothing at construction; a missing or
  // rejected key fails on the first request.
  ensureDaytonaEnvLoaded();
  const problem = daytonaCredentialProblem(process.env);
  if (problem) {
    throw new Error(problem);
  }
  if (!process.env.DAYTONA_API_KEY && !process.env.DAYTONA_JWT_TOKEN) {
    // The interactive prompt in `agentbox daytona login` handles first-run
    // setup; this error path is for non-TTY callers (CI, scripts).
    throw new Error(
      'Daytona credentials not configured. Run `agentbox daytona login` interactively, ' +
        'or set DAYTONA_API_KEY in the environment.',
    );
  }
  client = new Daytona().v2;
  return client;
}

/**
 * Delete a v2 image by id or name; a missing one is success. `images.get`
 * resolves either; the list (an eventually consistent search) is only a
 * fallback for a name the get missed, and only an exact name match counts.
 */
export async function deleteImageQuietly(ref: string): Promise<void> {
  const client = getClient();
  let id: string | undefined;
  try {
    id = (await client.images.get(ref)).id;
  } catch (err) {
    if (!isDaytonaNotFound(err)) throw err;
    const hit = (await client.images.list({ name: ref, limit: 1 })).items[0];
    id = hit?.name === ref ? hit.id : undefined;
  }
  if (!id) return;
  try {
    await client.images.delete(id);
  } catch (err) {
    if (!isDaytonaNotFound(err)) throw err;
  }
}

/**
 * Delete an image, or queue it when Daytona refuses because a live sandbox
 * still boots from it (see `pending-deletes.ts`). Other failures throw.
 */
export async function deleteImageOrQueue(ref: string): Promise<'deleted' | 'queued'> {
  try {
    await deleteImageQuietly(ref);
    return 'deleted';
  } catch (err) {
    if (!isDaytonaConflict(err)) throw err;
    queueImageDelete(ref);
    return 'queued';
  }
}

/** Retry every queued image delete once; never throws. */
export async function retryQueuedImageDeletes(): Promise<{ deleted: string[]; waiting: string[] }> {
  try {
    return await retryPendingImageDeletes((ref) => deleteImageQuietly(ref));
  } catch {
    return { deleted: [], waiting: [] };
  }
}

async function getSandbox(id: string): Promise<Sandbox> {
  return getClient().get(id);
}

async function maybeGetSandbox(id: string): Promise<Sandbox | null> {
  try {
    return await getClient().get(id);
  } catch (err) {
    if (isDaytonaNotFound(err)) return null;
    throw err;
  }
}

/**
 * Map Daytona's sandbox state onto our 4-value `CloudState`. Transitional
 * states are reported as where they are heading, so callers don't ping-pong.
 */
export function mapDaytonaState(s: string | undefined): CloudState {
  switch (s) {
    case 'queued':
    case 'creating':
    case 'starting':
    case 'started':
      return 'running';
    case 'stopping':
    case 'stopped':
      return 'stopped';
    case 'pausing':
    case 'paused':
      return 'paused';
    default:
      // destroying, destroyed, error, unknown
      return 'missing';
  }
}

/**
 * Parse a `cpu-memory-disk` size spec (e.g. `4-8-20`: cores, GiB, GiB) into
 * Daytona's `resources` shape. Returns `undefined` on any malformed input —
 * three positive integer slots are required.
 */
export function parseDaytonaSize(
  spec: string | undefined,
): { cpu: number; memory: number; disk: number } | undefined {
  if (!spec) return undefined;
  const parts = spec.trim().split('-');
  if (parts.length !== 3) return undefined;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n <= 0)) return undefined;
  return { cpu: nums[0]!, memory: nums[1]!, disk: nums[2]! };
}

/** `cpu-memory-disk` key for a resource triple. */
export function formatDaytonaSize(r: { cpu: number; memory: number; disk: number }): string {
  return `${String(r.cpu)}-${String(r.memory)}-${String(r.disk)}`;
}

/**
 * True when `req.image` names one of our own base images (`agentbox-base-*`)
 * that is not the current prepared base AND no longer exists in Daytona. A
 * bake on another machine (the control box hub) replaces the base without
 * re-pinning this machine's `box.imageDaytona`. An older base that still
 * exists is left alone: booting it is a real choice.
 */
export async function isStaleBasePin(
  req: Pick<CloudProvisionRequest, 'snapshot' | 'image'>,
  prepared: { base?: { imageRef: string } } | null | undefined,
  imageExists: (ref: string) => Promise<boolean>,
): Promise<boolean> {
  if (req.snapshot !== undefined) return false;
  const current = prepared?.base?.imageRef;
  if (!current || !req.image || req.image === current) return false;
  // Bakes pin the v2 image id (`img_...`); a name is what an older pin holds.
  if (!looksLikeOwnBaseName(req.image) && !/^img_/.test(req.image)) return false;
  return !(await imageExists(req.image));
}

async function daytonaImageExists(ref: string): Promise<boolean> {
  try {
    await getClient().images.get(ref);
    return true;
  } catch (err) {
    // Only a definite "not found" counts as gone; any other failure keeps the
    // pin as the user's choice so a blip can't silently swap their image.
    return !isDaytonaNotFound(err);
  }
}

/**
 * Pick the image a create boots: an explicit checkpoint/snapshot ref, else the
 * prepared base (the agent's variant, else the agentless one) when the request
 * names no image of its own, else the request's image.
 */
async function resolveBootImage(req: CloudProvisionRequest): Promise<string> {
  if (req.snapshot) return req.snapshot;
  const prepared = readPreparedDaytonaState();
  // A pinned base that no longer exists (a bake on another machine replaced it)
  // is treated as "our base", like the current base's own id.
  const stalePin = await isStaleBasePin(req, prepared, daytonaImageExists);
  if (stalePin && prepared?.base) {
    req.onLog?.(
      staleBasePinWarning({
        provider: 'daytona',
        configKey: 'box.imageDaytona',
        pinned: req.image ?? '',
        current: prepared.base.imageRef,
      }),
    );
  }
  // `box.imageDaytona` is pinned to the base by every bake and adopt, so by the
  // time we get here `req.image` normally IS our agentless base — treat that
  // (and the default ref, and an unset one) as "no explicit choice", or the
  // pin silently defeats variant selection.
  const refIsOurBase =
    stalePin ||
    !req.image ||
    req.image === DEFAULT_BOX_IMAGE_REF ||
    req.image === prepared?.base?.imageRef;
  if (!refIsOurBase) {
    // A `box.imageDaytona` still naming a Daytona v0 snapshot, with no v2 bake
    // recorded yet (a schema-2 prepared file reads as none): say what to do
    // rather than let the create fail on a raw "not found".
    if (
      !prepared?.base &&
      looksLikeOwnBaseName(req.image) &&
      !(await daytonaImageExists(req.image))
    ) {
      throw new Error(
        `'${req.image}' is a Daytona v0 base, which v2 cannot boot. Run ` +
          '`agentbox prepare --provider daytona` to bake a v2 base image.',
      );
    }
    return req.image;
  }
  const entry =
    preparedEntryFor(prepared, agentSetArg(normalizeAgentSet(req.agents))) ??
    preparedEntryFor(prepared, '');
  if (!entry) {
    throw new Error(
      'no Daytona base image to boot. Run `agentbox prepare --provider daytona` to bake one.',
    );
  }
  if (req.location) {
    const verdict = daytonaPlacementVerdict(req.location, entry.extras?.imageRegion);
    if (!verdict.offered) throw new Error(`${verdict.reason ?? ''} Or create without --location.`);
  }
  return entry.imageRef;
}

/**
 * `create`, restating a missing checkpoint image: a checkpoint taken on
 * Daytona v0 was a v0 snapshot, which did not carry over to v2.
 */
async function createOrExplain(
  req: CloudProvisionRequest,
  image: string,
  opts: CreateSandboxOptions,
): Promise<Sandbox> {
  try {
    return await getClient().create(image, opts);
  } catch (err) {
    if (req.snapshot && isDaytonaNotFound(err)) {
      throw new Error(
        `daytona: checkpoint image '${req.snapshot}' does not exist. A checkpoint taken on ` +
          'Daytona v0 did not carry over to v2: take a new one with `agentbox checkpoint create`.',
      );
    }
    throw err;
  }
}

export const daytonaBackend: CloudBackend = {
  name: 'daytona',

  async provision(req: CloudProvisionRequest): Promise<CloudHandle> {
    // No-retry: provision is non-idempotent — a 504 after the request reaches
    // the origin could create a duplicate billable sandbox we can't reference
    // for cleanup.
    return retry(
      'provision',
      async () => {
        let resources: { cpu: number; memory: number; disk: number } = {
          ...DAYTONA_DEFAULT_RESOURCES,
        };
        if (req.size && req.size.length > 0) {
          const parsed = parseDaytonaSize(req.size);
          if (parsed) resources = parsed;
          else {
            req.onLog?.(
              `daytona: ignoring invalid size '${req.size}' (expected 'cpu-memory-disk', e.g. '4-8-20')`,
            );
          }
        } else if (req.resources) {
          resources = { ...resources, ...req.resources } as typeof resources;
        }
        const image = await resolveBootImage(req);
        const region =
          req.location && req.location.length > 0 ? req.location : DAYTONA_DEFAULT_REGION;
        const idleStopMs = daytonaIdleStopMs(req.timeoutMs);
        const sandbox = await createOrExplain(req, image, {
          region,
          persistent: true,
          user: BOX_USER,
          resources,
          env: {
            // Our own launcher starts dockerd (agentbox-dockerd-start). Daytona's
            // `auto` mode starts it too, but leaves the socket unusable for vscode.
            DAYTONA_DOCKER_START: 'off',
            ...req.env,
          },
          labels: { 'agentbox.name': req.name },
          lifecyclePolicy: daytonaLifecyclePolicy(idleStopMs),
          // A fresh image's first boot took 36 s; a cold one can take minutes.
          waitSeconds: 900,
        });
        // `create` hands the sandbox back when its wait ends, also in an error
        // state or out of time: a box that never started is a failed create,
        // and it must not be left behind (it would bill, unrecorded).
        if (sandbox.state !== 'started') {
          await getClient()
            .delete(sandbox.id, { timeoutSeconds: 0 })
            .catch(() => {});
          throw new Error(
            `daytona: sandbox ${sandbox.id} did not start (state ${sandbox.state}` +
              `${sandbox.error ? `: ${sandbox.error}` : ''}); it was deleted`,
          );
        }
        return {
          sandboxId: sandbox.id,
          sandboxClass: DAYTONA_V2_CLASS,
          landedLocation: sandbox.region ?? region,
          landedSize: formatDaytonaSize(resources),
          sessionTimeoutMs: idleStopMs,
        };
      },
      { retryOnAmbiguous: false, attemptTimeoutMs: 960_000 },
    );
  },

  async get(sandboxId: string): Promise<CloudHandle | null> {
    return retry('get', async () => {
      const sb = await maybeGetSandbox(sandboxId);
      return sb ? { sandboxId: sb.id, sandboxClass: DAYTONA_V2_CLASS } : null;
    });
  },

  async list(): Promise<CloudSandboxSummary[]> {
    return retry('list', async () => {
      const items: CloudSandboxSummary[] = [];
      // `iter` pages through `list`, which is consistent (unlike `search`).
      for await (const sb of getClient().iter()) {
        const summary: CloudSandboxSummary = { sandboxId: sb.id };
        const friendly = sb.labels?.['agentbox.name'] ?? sb.name;
        if (friendly) summary.name = friendly;
        if (sb.createdAt) summary.createdAt = sb.createdAt;
        summary.state = mapDaytonaState(sb.state);
        items.push(summary);
      }
      return items;
    });
  },

  async start(h: CloudHandle): Promise<void> {
    assertV2(h);
    return retry(
      'start',
      async () => {
        const sb = await getSandbox(h.sandboxId);
        if (sb.state === 'started') return;
        // A paused sandbox resumes with its memory; start would discard it.
        if (sb.state === 'paused') await sb.resume({ timeoutSeconds: 120 });
        else await sb.start({ timeoutSeconds: 120 });
      },
      { attemptTimeoutMs: 150_000 },
    );
  },

  async stop(h: CloudHandle): Promise<void> {
    assertV2(h);
    return retry(
      'stop',
      async () => {
        const sb = await getSandbox(h.sandboxId);
        if (sb.state === 'stopped') return;
        await sb.stop({ timeoutSeconds: 120 });
      },
      { attemptTimeoutMs: 150_000 },
    );
  },

  async pause(h: CloudHandle): Promise<void> {
    assertV2(h);
    return retry(
      'pause',
      async () => {
        const sb = await getSandbox(h.sandboxId);
        if (sb.state === 'paused' || sb.state === 'stopped') return;
        await sb.pause({ timeoutSeconds: 120 });
      },
      { attemptTimeoutMs: 150_000 },
    );
  },

  async resume(h: CloudHandle): Promise<void> {
    assertV2(h);
    return retry(
      'resume',
      async () => {
        const sb = await getSandbox(h.sandboxId);
        if (sb.state === 'started') return;
        // An explicitly stopped box has no memory to resume.
        if (sb.state === 'stopped') await sb.start({ timeoutSeconds: 120 });
        else await sb.resume({ timeoutSeconds: 120 });
      },
      { attemptTimeoutMs: 150_000 },
    );
  },

  /**
   * Daytona's idle timeout is an inactivity window that any authenticated
   * preview request resets — including the host relay's own continuous
   * polling, which therefore holds every tracked box open. The host keepalive
   * loop reads this and pauses an idle box itself. See
   * `CloudBackend.timeoutModel`.
   */
  timeoutModel: 'inactivity',

  /**
   * A v2 pause keeps memory: running processes survive it. False for a v0
   * record, so the keepalive never tries to idle-pause one (every op on it is
   * refused).
   */
  pauseKeepsProcesses(h: CloudHandle): boolean {
    return isDaytonaV2Handle(h);
  },

  /**
   * Hold the box open while the in-box agent is working: reset the idle timer
   * and re-anchor the wall-clock lifetime to a full window from now (it counts
   * from each start/resume, and an update re-anchors it). Both deadline args
   * are unused — the call itself is the signal.
   */
  async renewTimeout(h: CloudHandle): Promise<void> {
    // Nothing to hold open on a v0 box, and the keepalive would log it every tick.
    if (!isDaytonaV2Handle(h)) return;
    await retry(
      'renewTimeout',
      async () => {
        const sb = await getSandbox(h.sandboxId);
        await sb.resetIdleTimer();
        await sb.updateLifecyclePolicy({
          timeoutSeconds: DAYTONA_LIFETIME_SECONDS,
          onTimeout: 'pause',
        });
      },
      { attemptTimeoutMs: 30_000 },
    );
  },

  async destroy(h: CloudHandle): Promise<void> {
    // A v0 box cannot be reached from here, so dropping the local record is all
    // destroy can do; every other op on it explains that the sandbox must be
    // deleted at app.daytona.io. Throwing here would leave the record stuck:
    // the hub reports a failed destroy and the CLI aborts, `--force` or not.
    if (!isDaytonaV2Handle(h)) return;
    return retry(
      'destroy',
      async () => {
        try {
          await getClient().delete(h.sandboxId, { timeoutSeconds: 60 });
        } catch (err) {
          if (isDaytonaNotFound(err)) return; // already gone — destroy is idempotent
          // v2 delete always waits; a wait that ran out means the delete was
          // accepted and is still running, which is what destroy needs.
          if ((err as { name?: unknown })?.name === 'RequestTimeoutError') return;
          throw err;
        }
        // This box may have been the last one holding an image a re-bake
        // replaced: retry those deletes now.
        await retryQueuedImageDeletes();
      },
      { attemptTimeoutMs: 120_000 },
    );
  },

  async state(h: CloudHandle): Promise<CloudState> {
    if (!isDaytonaV2Handle(h)) return 'missing';
    return retry('state', async () => {
      const sb = await maybeGetSandbox(h.sandboxId);
      if (!sb) return 'missing';
      return mapDaytonaState(sb.state);
    });
  },

  async exec(h: CloudHandle, cmd: string, opts?: CloudExecOptions): Promise<CloudExecResult> {
    assertV2(h);
    const attemptTimeoutMs = opts?.attemptTimeoutMs ?? 120_000;
    return retry(
      'exec',
      async () => {
        const sb = await getSandbox(h.sandboxId);
        const r = await sb.process.run(cmd, {
          ...(opts?.cwd ? { cwd: opts.cwd } : {}),
          ...(opts?.env ? { env: opts.env } : {}),
          // The sandbox user is the box user; only a different one (the bake's
          // `root` steps) is passed through.
          ...(opts?.user && opts.user !== BOX_USER ? { user: opts.user } : {}),
          // Below the client's per-attempt race (90% of it, so a short budget is
          // not cut to nothing), so a command that runs out of
          // time ends as `timed_out` (exit 124) rather than as an ambiguous
          // attempt timeout that would run a non-idempotent command again.
          // `executionTimeoutSeconds` ends the process; `timeoutSeconds` alone
          // only bounds our wait and leaves it running.
          executionTimeoutSeconds: Math.max(1, Math.floor((attemptTimeoutMs * 0.9) / 1000)),
          timeoutSeconds: Math.max(1, Math.floor((attemptTimeoutMs * 0.9) / 1000)),
        });
        const exitCode =
          typeof r.exitCode === 'number' ? r.exitCode : r.reason === 'timed_out' ? 124 : 1;
        return { exitCode, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
      },
      { attemptTimeoutMs, noRetry: opts?.noRetry },
    );
  },

  async uploadFile(h: CloudHandle, localPath: string, remotePath: string): Promise<void> {
    assertV2(h);
    return retry(
      'uploadFile',
      async () => {
        const sb = await getSandbox(h.sandboxId);
        await sb.fs.uploadFile(localPath, remotePath);
      },
      { attemptTimeoutMs: 300_000 },
    );
  },

  async downloadFile(h: CloudHandle, remotePath: string, localPath: string): Promise<void> {
    assertV2(h);
    return retry(
      'downloadFile',
      async () => {
        const sb = await getSandbox(h.sandboxId);
        // v2 does not create missing local parent directories.
        mkdirSync(dirname(localPath), { recursive: true });
        await sb.fs.downloadFile(remotePath, localPath);
      },
      { attemptTimeoutMs: 300_000 },
    );
  },

  async listFiles(h: CloudHandle, remoteDir: string): Promise<CloudFileEntry[]> {
    assertV2(h);
    return retry('listFiles', async () => {
      const sb = await getSandbox(h.sandboxId);
      const page = await sb.fs.list(remoteDir);
      return page.items.map((f) => ({ name: f.name, isDir: Boolean(f.isDir) }));
    });
  },

  async previewUrl(h: CloudHandle, port: number): Promise<CloudPreviewUrl> {
    assertV2(h);
    return retry('previewUrl', async () => {
      const sb = await getSandbox(h.sandboxId);
      const p = await sb.ports.previewLink(port);
      // The host CloudBoxPoller sends `token` as `x-daytona-preview-token`. It
      // expires an hour after minting and changes on resume, so the relay
      // re-mints it through `refreshPreviewUrl` when a poll is refused.
      return { url: p.url, token: p.token };
    });
  },

  async refreshPreviewUrl(h: CloudHandle, port: number): Promise<CloudPreviewUrl> {
    return daytonaBackend.previewUrl(h, port);
  },

  async signedPreviewUrl(
    h: CloudHandle,
    port: number,
    expiresInSeconds: number,
  ): Promise<CloudPreviewUrl> {
    assertV2(h);
    return retry('signedPreviewUrl', async () => {
      const sb = await getSandbox(h.sandboxId);
      const s = await sb.ports.signedPreviewLink(port, {
        // 7 days is the deployment cap.
        expiresInSeconds: Math.min(Math.max(1, Math.round(expiresInSeconds)), 604_800),
      });
      return { url: s.url, token: s.token };
    });
  },

  /**
   * A checkpoint is a v2 image captured from the running box (filesystem
   * only). It runs live: Phase 0 measured ~54 s to ready with no stop, so the
   * box keeps its processes. A box booted from it starts fresh, at any size.
   * No retry on ambiguous failures: a retried capture would collide on the name.
   */
  async createSnapshot(h: CloudHandle, snapshotName: string): Promise<void> {
    assertV2(h);
    // The capture itself runs once: a retried `captureImage` would collide on
    // the name it already took. Only the wait is retried.
    const sb = await retry('createSnapshot.get', () => getSandbox(h.sandboxId));
    const started = await retry(
      'createSnapshot.capture',
      () => sb.captureImage({ name: snapshotName }),
      { noRetry: true, attemptTimeoutMs: 120_000 },
    );
    // A capture that does not end ready would otherwise sit there under its
    // name, unrecorded and billed: delete it on any failure, a thrown wait too.
    let img: Awaited<ReturnType<DaytonaV2Client['images']['get']>>;
    try {
      img = await retry(
        'createSnapshot.wait',
        () => getClient().images.get(started.id, { wait: 'ready', timeoutSeconds: 1800 }),
        { attemptTimeoutMs: 1_900_000, noRetry: true },
      );
    } catch (err) {
      await deleteImageQuietly(started.id).catch(() => {});
      throw err;
    }
    if (img.status !== 'ready') {
      await deleteImageQuietly(started.id).catch(() => {});
      throw new Error(
        `daytona: checkpoint image '${snapshotName}' ended ${img.status}` +
          (img.error ? `: ${img.error}` : ''),
      );
    }
  },

  async deleteSnapshot(snapshotName: string): Promise<void> {
    return retry('deleteSnapshot', () => deleteImageQuietly(snapshotName));
  },

  async attachArgv(h: CloudHandle): Promise<string[]> {
    assertV2(h);
    return retry('attachArgv', async () => {
      // A fresh `get` carries the region's SSH gateway host and port.
      const sb = await getSandbox(h.sandboxId);
      const host = sb.sshGatewayHost;
      if (!host) throw new Error(`daytona: no SSH gateway reported for ${h.sandboxId}`);
      // Scoped to SSH on this one sandbox. There is no revoke call in v2, so the
      // token's own lifetime is what bounds it.
      const t = await sb.createAccessToken({ operations: ['ssh'], ports: [], ttlSeconds: 3600 });
      return [
        'ssh',
        '-p',
        String(sb.sshGatewayPort ?? 2222),
        // First-connect to a never-seen gateway fingerprint should be silent in
        // a PTY — the user already authenticated via Daytona's API.
        '-o',
        'StrictHostKeyChecking=accept-new',
        `${sb.id}#${t.accessToken}@${host}`,
      ];
    });
  },
};

/** The continent a Daytona region sits in (`us`, `eu`), or undefined for `earth` / unknown. */
function daytonaContinent(region: string): string | undefined {
  const r = region.trim();
  if (r === 'us' || r.startsWith('us-')) return 'us';
  if (r === 'eu' || r.startsWith('eu-')) return 'eu';
  return undefined;
}

/**
 * Can a box requested in `boxRegion` boot an image stored in `imageRegion`?
 * Daytona places a box in a city that holds its image. Measured: an image in
 * `us-east` boots a box requested in `earth`. A box pinned to the other
 * continent cannot find the image there, so that is refused up front; within
 * one continent (or for a region we cannot place) Daytona decides at create.
 */
export function daytonaPlacementVerdict(
  boxRegion: string,
  imageRegion: string | undefined,
): PlacementCheck {
  if (!imageRegion) return { offered: true };
  const box = daytonaContinent(boxRegion);
  const image = daytonaContinent(imageRegion);
  if (box && image && box !== image) {
    return {
      offered: false,
      reason:
        `The daytona base image is in ${imageRegion}, so a box in '${boxRegion}' cannot boot it. ` +
        `Bake one there: agentbox prepare --provider daytona --force --location ${boxRegion}.`,
    };
  }
  return { offered: true };
}

/**
 * `ProviderModule.checkPlacement` for daytona: can the prepared base (the
 * agent's variant, else the agentless one) boot in `location`? Null when there
 * is nothing to check.
 */
export async function checkDaytonaPlacement(q: {
  size?: string;
  location: string;
  agents?: string[];
}): Promise<PlacementCheck | null> {
  const region = q.location.trim();
  const prepared = readPreparedDaytonaState();
  const entry =
    preparedEntryFor(prepared, agentSetArg(normalizeAgentSet(q.agents))) ??
    preparedEntryFor(prepared, '');
  if (!region || !entry) return null;
  return daytonaPlacementVerdict(region, entry.extras?.imageRegion);
}
