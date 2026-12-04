/**
 * DigitalOcean `CloudBackend` — maps the provider-neutral cloud primitives
 * onto OpenSSH + the DigitalOcean API v2. Mirrors the Hetzner backend; the
 * shape is identical (1 Droplet per box, SSH ControlMaster for all I/O,
 * per-box Cloud Firewall locked to the host egress IP, snapshot-based
 * checkpoints). The DigitalOcean-specific wrinkles:
 *
 *   - `createDroplet` returns no IP — the droplet boots over ~30-60s, so we
 *     poll `getDroplet` until status `active` + a public IPv4 appears.
 *   - Droplet mutations (power_on/off, snapshot) return an *action id* that
 *     must be polled via `getAction` until `completed`.
 *   - The Cloud Firewall is created *before* the droplet and attached via a
 *     unique per-box tag, so DigitalOcean auto-applies it at boot. The
 *     firewall id is a UUID string, discovered at destroy/sync time by tag.
 */

import { readDigitalOceanCredStatus } from './credentials.js';
import { existsSync } from 'node:fs';
import { rm, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execa } from 'execa';
import { resolve as resolvePath } from 'node:path';
import type {
  CloudBackend,
  CloudExecResult,
  CloudFileEntry,
  CloudHandle,
  CloudPreviewUrl,
  CloudProvisionRequest,
  CloudSandboxSummary,
  CloudState,
} from '@agentbox/core';
import { looksLikeOwnBaseName, parseSwapSpec, staleBasePinWarning } from '@agentbox/sandbox-cloud';
import { generateBoxCloudInit } from './cloud-init.js';
import {
  DigitalOceanApiError,
  makeDigitalOceanClient,
  type DigitalOceanClient,
  type DigitalOceanDroplet,
  type DigitalOceanDropletStatus,
} from './client.js';
import { CREATE_EGRESS_HINT, INBOUND_EGRESS_HINT, REPAIR_EGRESS_HINT } from './egress-ip.js';
import {
  boxFirewallSources,
  createPerBoxFirewall,
  decodeBoxFirewall,
  deletePerBoxFirewall,
  DEVICE_TAG_PREFIX,
  findFirewallForDroplet,
  writeBoxFirewall,
  type BoxFirewallSsh,
} from './firewall.js';
import { pollUntil } from './poll.js';
import {
  mapDigitalOceanProvisionError,
  resolveProjectChoice,
  validateSizeChoice,
} from './preflight.js';
import {
  preparedEntryFor,
  readPreparedState,
  type PreparedDigitalOceanState,
} from './prepared-state.js';
import { ensureDigitalOceanBaseSnapshot } from './prepare.js';
import { mintSshKey } from './ssh-key.js';
import {
  prepareCommandFor,
  agentSetArg,
  createTimeSelf,
  describeInbound,
  detectDeviceCidrs,
  withInboundPolicy,
  type DeviceAllowEntry,
  deviceEntryNeedsUpdate,
  detectEgressCidr,
  firewallBlockedHint,
  repairOutcome,
  isControlBoxProcess,
  localMachineKey,
  normalizeAgentSet,
  parseInboundSpec,
  selfDeviceEntry,
  staticInboundSources,
  upsertDeviceEntry,
} from '@agentbox/sandbox-core';
import type { InboundPolicy } from '@agentbox/core';
import { waitForSsh, sshOptArgs, type SshTargetArgs } from './ssh-cli.js';
import { SshTunnelManager, defaultBoxSshDir } from './ssh-tunnel.js';
import { withDigitalOceanRetry } from './retry.js';

export const DIGITALOCEAN_DEFAULT_BOX_IMAGE_REF = 'agentbox-base';

/**
 * The cloud-provider scaffolding defaults `req.image` to `'agentbox/box:dev'`
 * (the docker provider's local image tag) when nothing else is specified.
 * That value is meaningless on DigitalOcean — we recognize it (alongside our
 * own sentinel + plain undefined) as "use the digitalocean base snapshot."
 */
const SCAFFOLDING_FALLBACK_IMAGE = 'agentbox/box:dev';
const VPS_USER = 'vscode';
const PROVISION_SSH_DEADLINE_MS = 10 * 60_000;
const PROVISION_DROPLET_DEADLINE_MS = 5 * 60_000;
const ACTION_DEADLINE_MS = 5 * 60_000;
const FLUSH_TIMEOUT_MS = 120_000;
const SNAPSHOT_DEADLINE_MS = 30 * 60_000;
// s-2vcpu-4gb: 2 vCPU / 4 GB / 80 GB SSD — the closest match to Hetzner's
// cx23 default. nyc3 is a broadly-available US region.
export const DIGITALOCEAN_DEFAULT_SIZE = 's-2vcpu-4gb';
const DIGITALOCEAN_DEFAULT_REGION = 'nyc3';

/**
 * Secrets that must never land in the world-readable (0644) cloud-init
 * `/etc/agentbox/box.env`. The relay token reaches in-box ctl via the daemon's
 * 0600 `relay.env` (written by the bootstrap exec that carries these in its
 * process env); the bridge token stays in the daemon's process env. Mirrors the
 * Hetzner backend.
 */
const CLOUD_INIT_BOX_ENV_EXCLUDE = new Set<string>([
  'AGENTBOX_RELAY_URL',
  'AGENTBOX_RELAY_TOKEN',
  'AGENTBOX_BRIDGE_TOKEN',
]);

/**
 * Build the cloud-init `box.env` passthrough: the `AGENTBOX_*` identity/portless
 * vars, with the relay/bridge secrets in `CLOUD_INIT_BOX_ENV_EXCLUDE` stripped
 * (cloud-init writes box.env 0644 — those secrets travel via the daemon's 0600
 * `relay.env` / process env instead). Exported for unit testing.
 */
export function cloudInitBoxEnv(
  env: Record<string, string | undefined> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && k.startsWith('AGENTBOX_') && !CLOUD_INIT_BOX_ENV_EXCLUDE.has(k)) {
      out[k] = v;
    }
  }
  return out;
}

/** Module-level tunnel manager — one ControlMaster per box for this process. */
const tunnels = new SshTunnelManager();

/**
 * Map a DigitalOcean droplet status onto the four-value `CloudState` everyone
 * else consumes. `new` (provisioning) reports as 'running' so callers don't
 * ping-pong; 'off' maps to 'paused' (DigitalOcean stop = power off, vs
 * Daytona's archive); 'archive' is a rare locked state we surface as paused.
 */
function mapState(s: DigitalOceanDropletStatus | string | undefined): CloudState {
  switch (s) {
    case 'active':
    case 'new':
      return 'running';
    case 'off':
    case 'archive':
      return 'paused';
    default:
      return 'missing';
  }
}

function client(): DigitalOceanClient {
  return makeDigitalOceanClient();
}

/** Extract the droplet's public IPv4 address, if assigned yet. */
function publicIpv4(droplet: DigitalOceanDroplet): string | undefined {
  return droplet.networks.v4.find((n) => n.type === 'public')?.ip_address;
}

async function getDropletStrict(id: number): Promise<DigitalOceanDroplet> {
  const d = await client().getDroplet(id);
  if (!d) {
    throw new Error(`digitalocean: droplet ${String(id)} not found (already destroyed?)`);
  }
  return d;
}

/** Sanitize a box name into a DigitalOcean tag fragment (alnum / dash / underscore). */
function sanitizeTag(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 200);
}

/**
 * Poll a DigitalOcean action id until it reaches `completed`. Throws if the
 * action ends `errored` or the deadline elapses.
 */
async function waitAction(
  c: DigitalOceanClient,
  actionId: number,
  label: string,
  deadlineMs: number,
): Promise<void> {
  await pollUntil(
    label,
    async () => {
      const a = await c.getAction(actionId);
      if (!a) return null;
      if (a.status === 'errored') {
        throw new Error(`digitalocean: action ${String(actionId)} (${label}) errored`);
      }
      return a.status === 'completed' ? a : null;
    },
    { deadlineMs, intervalMs: 2_000, maxIntervalMs: 8_000 },
  );
}

/**
 * Resolve a `CloudProvisionRequest.image|snapshot` into a DigitalOcean image
 * ref. Precedence: `req.snapshot` → `req.image`:
 *   - the sentinel `agentbox-base` (or the scaffolding fallback / undefined)
 *     → load the snapshot id from `digitalocean-prepared.json`.
 *   - a numeric string → use as a snapshot/image id.
 *   - any other string → treated as a snapshot name (checkpoint) and looked
 *     up via the API; falls through to a DigitalOcean stock image slug.
 */
export function refNamesPreparedBase(
  prepared: PreparedDigitalOceanState | null,
  req: Pick<CloudProvisionRequest, 'snapshot' | 'image'>,
): boolean {
  // `box.imageDigitalocean` is pinned to the base's own name by every bake, so
  // by create time the ref usually NAMES OUR OWN BASE rather than being the
  // sentinel. Treat that as "no explicit choice": otherwise the pin silently
  // defeats variant selection and every box boots the agentless base. A ref
  // naming anything else (a checkpoint, a stock slug, an explicit --image) is a
  // real choice and wins.
  if (req.snapshot) return false;
  const pinned = preparedEntryFor(prepared, '');
  if (pinned === undefined) return false;
  const ref = req.image;
  return ref === pinned.description || ref === String(pinned.imageId);
}

/**
 * Which variant key a resolved image id actually came from (`''` = the
 * agentless base), or undefined when it is not one of our prepared snapshots.
 *
 * Read the tier off the RESOLVED id rather than off `req.agents`: create falls
 * back to the base when no variant was baked, so an `agentbox claude` box on a
 * base-only account is running the base. Telling that user their "claude
 * snapshot" is in the wrong region, and to re-bake with `--agents claude`,
 * describes a snapshot that does not exist.
 */
export function resolvedVariantForImage(
  prepared: PreparedDigitalOceanState | null,
  imageId: number | string,
): string | undefined {
  for (const [key, entry] of Object.entries(prepared?.variants ?? {})) {
    if (entry.imageId === imageId) return key;
  }
  return prepared?.base?.imageId === imageId ? '' : undefined;
}

export function preparedImageIdFor(
  prepared: PreparedDigitalOceanState | null,
  req: Pick<CloudProvisionRequest, 'agents'>,
): number | undefined {
  // Prefer the derived snapshot baked for exactly this agent set — it already
  // carries the agent, so the box skips the per-box install. Falling back to
  // the agentless base is not a failure: `ensureAgentInstalled` puts the agent
  // in at first use, which is also what an un-re-prepared older base does.
  const variant = preparedEntryFor(prepared, agentSetArg(normalizeAgentSet(req.agents)));
  return variant?.imageId ?? prepared?.base?.imageId;
}

/** The agent set of the variant `imageId` is, or '' for the agentless base. */
function variantSetFor(
  prepared: PreparedDigitalOceanState | null,
  req: Pick<CloudProvisionRequest, 'agents'>,
  imageId: number,
): string {
  const set = agentSetArg(normalizeAgentSet(req.agents));
  return set && preparedEntryFor(prepared, set)?.imageId === imageId ? set : '';
}

/** The name of the prepared snapshot (base or variant) with this id, for messages. */
function preparedDescriptionFor(
  prepared: PreparedDigitalOceanState | null,
  imageId: number,
): string {
  const entries = [prepared?.base, ...Object.values(prepared?.variants ?? {})];
  const hit = entries.find((e) => e?.imageId === imageId);
  return hit ? `'${hit.description}' (id ${String(imageId)})` : `id ${String(imageId)}`;
}

export interface ResolveImageRefDeps {
  readPrepared: () => PreparedDigitalOceanState | null;
  ensureBase: () => Promise<unknown>;
}

const defaultResolveDeps: ResolveImageRefDeps = {
  readPrepared: readPreparedState,
  ensureBase: ensureDigitalOceanBaseSnapshot,
};

export async function resolveImageRef(
  c: Pick<DigitalOceanClient, 'listSnapshots' | 'getImageBySlug' | 'getSnapshot'>,
  req: CloudProvisionRequest,
  deps: ResolveImageRefDeps = defaultResolveDeps,
): Promise<number | string> {
  const ref = req.snapshot ?? req.image;
  const preparedBaseFor = async (): Promise<number> => {
    await deps.ensureBase();
    const prepared = deps.readPrepared();
    const imageId = preparedImageIdFor(prepared, req);
    if (imageId === undefined) {
      throw new Error(
        'no DigitalOcean base snapshot found — run `agentbox prepare --provider digitalocean` to bake one.',
      );
    }
    // The prepared record can be as stale as a pin: a bake elsewhere replaced
    // and deleted the snapshot it names. Say so, rather than let the droplet
    // create answer "422 invalid image".
    if (!(await c.getSnapshot(String(imageId)))) {
      throw new Error(
        `digitalocean: the prepared snapshot ${preparedDescriptionFor(prepared, imageId)} ` +
          'no longer exists in this account (a bake on another machine likely replaced it). ' +
          `Run \`${prepareCommandFor('digitalocean', variantSetFor(prepared, req, imageId))}\` to refresh it.`,
      );
    }
    return imageId;
  };
  // Read before `ensureBase()` (which may bake and rewrite the file) purely to
  // answer "does ref name our base?"; `preparedBaseFor` re-reads.
  const refIsOurBase = refNamesPreparedBase(deps.readPrepared(), req);
  if (
    !ref ||
    ref === DIGITALOCEAN_DEFAULT_BOX_IMAGE_REF ||
    ref === SCAFFOLDING_FALLBACK_IMAGE ||
    refIsOurBase
  ) {
    return preparedBaseFor();
  }
  if (/^\d+$/.test(ref)) {
    return Number.parseInt(ref, 10);
  }
  // Snapshot-by-name first (checkpoints use that).
  const snap = (await c.listSnapshots()).find((s) => s.name === ref);
  if (snap) return Number.parseInt(snap.id, 10);
  if (req.snapshot) {
    throw new Error(
      `digitalocean: snapshot '${ref}' not found in this account — it may have been deleted. ` +
        'Run `agentbox checkpoint list` to see the ones that still exist.',
    );
  }
  // A pinned base name that no longer exists: a bake on another machine (the
  // control box hub) replaced the base without re-pinning this machine's
  // config. Sending it on as a slug gets "422 invalid image"; the user meant
  // "our base", so boot the current one and say how to clear the pin.
  if (looksLikeOwnBaseName(ref)) {
    const imageId = await preparedBaseFor();
    const prepared = deps.readPrepared();
    const current = [prepared?.base, ...Object.values(prepared?.variants ?? {})].find(
      (e) => e?.imageId === imageId,
    )?.description;
    req.onLog?.(
      staleBasePinWarning({
        provider: 'digitalocean',
        configKey: 'box.imageDigitalocean',
        pinned: ref,
        current: current ?? String(imageId),
        currentId: current ? imageId : undefined,
      }),
    );
    return imageId;
  }
  // Last, a DigitalOcean stock image slug (e.g. `ubuntu-24-04-x64`). Check it
  // exists so a typo fails here, naming the ref, instead of as a bare 422.
  if (await c.getImageBySlug(ref)) return ref;
  throw new Error(
    `digitalocean: image '${ref}' not found — it is neither a snapshot in this account nor a ` +
      'DigitalOcean image slug. Check `box.imageDigitalocean` / `--image`, or unset it to boot ' +
      'the prepared base.',
  );
}

/**
 * Per-box state we need across method calls. Lives on disk under
 * `~/.agentbox/digitalocean/boxes/<sandboxId>/` and is the source of truth
 * for the SSH identity.
 */
interface PerBoxState {
  dir: string;
  identity: string;
  knownHosts: string;
}

/** Pause before re-reading a box we just wrote (lets a racing write land). */
const VERIFY_SETTLE_MS = 1_500;

/**
 * Upsert this machine's entry with read → write → re-read. DigitalOcean has
 * no conditional update, so two machines repairing one box at once can each
 * overwrite the other's entry; the re-read catches a lost write and redoes it
 * (bounded). A droplet or firewall that is gone is nothing to repair.
 */
async function ensureSelfOnFirewall(
  sandboxId: string,
  policy: InboundPolicy | undefined,
  cidrs: string[],
): Promise<{ changed: boolean; detail?: string }> {
  const c = client();
  const id = Number.parseInt(sandboxId, 10);
  const key = localMachineKey();
  const hub = isControlBoxProcess();
  let wrote = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const droplet = await c.getDroplet(id);
    if (!droplet) return { changed: false };
    const fw = await findFirewallForDroplet(c, id, droplet.tags ?? []);
    if (!fw) return { changed: false };
    const current = decodeBoxFirewall(fw, droplet.tags ?? [], staticInboundSources(policy));
    if (!deviceEntryNeedsUpdate(current.entries, current.staticSources, key, cidrs, hub)) {
      return repairOutcome({
        entries: current.entries,
        staticSources: current.staticSources,
        key,
        cidrs,
        wrote,
      });
    }
    const next: BoxFirewallSsh = {
      staticSources: current.staticSources,
      entries: upsertDeviceEntry(current.entries, selfDeviceEntry(cidrs, { key, hub })),
    };
    await writeBoxFirewall(c, fw, { id, tags: droplet.tags ?? [] }, next);
    wrote = true;
    await new Promise((r) => setTimeout(r, VERIFY_SETTLE_MS));
  }
  throw new Error(
    `digitalocean: this machine's firewall entry on droplet ${sandboxId} kept being overwritten by a concurrent update`,
  );
}

function perBoxDir(sandboxId: string): string {
  return resolvePath(defaultBoxSshDir(sandboxId), '..');
}

async function ensurePerBoxState(sandboxId: string): Promise<PerBoxState> {
  const dir = perBoxDir(sandboxId);
  const sshDir = join(dir, 'ssh');
  await mkdir(sshDir, { recursive: true, mode: 0o700 });
  return {
    dir,
    identity: join(sshDir, 'id_ed25519'),
    knownHosts: join(sshDir, 'known_hosts'),
  };
}

function bashScript(s: string): string {
  // Always run remote commands under bash -lc so /etc/profile.d/agentbox.sh
  // (and the PATH prepend / DISPLAY / AGENT_BROWSER_* it sets) get sourced.
  return `bash -lc ${shellQuote(s)}`;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function buildSshTarget(state: PerBoxState, vpsIp: string, controlPath?: string): SshTargetArgs {
  return {
    host: vpsIp,
    user: VPS_USER,
    identity: state.identity,
    knownHosts: state.knownHosts,
    controlPath,
  };
}

async function ensureTunnel(sandboxId: string, state: PerBoxState, vpsIp: string): Promise<void> {
  if (tunnels.has(sandboxId)) return;
  try {
    await tunnels.open({
      boxId: sandboxId,
      vpsHost: vpsIp,
      vpsUser: VPS_USER,
      identity: state.identity,
    });
  } catch (err) {
    // A firewall that doesn't admit this machine surfaces as an opaque SSH
    // connect timeout: say which case it is and the fix that works for it.
    // Best-effort — never mask the original error.
    const hint = await firewallBlockHintFor(sandboxId).catch(() => null);
    if (hint) throw new Error(`${(err as Error).message}\n\n${hint}`);
    throw err;
  }
}

/** The CLI box ref for a droplet: its name minus the create-time `agentbox-` / `-<stamp>` wrapping. */
function boxRefFromDropletName(name: string, sandboxId: string): string {
  return /^agentbox-(.+)-[0-9a-z]+-[0-9a-z]{6}$/.exec(name)?.[1] ?? sandboxId;
}

async function firewallBlockHintFor(sandboxId: string): Promise<string | null> {
  const c = client();
  const id = Number.parseInt(sandboxId, 10);
  const droplet = await c.getDroplet(id);
  if (!droplet) return null;
  const fw = await findFirewallForDroplet(c, id, droplet.tags ?? []);
  if (!fw) return null;
  const decoded = decodeBoxFirewall(fw, droplet.tags ?? [], []);
  // A FRESH probe: a stale value could hide the very mismatch this explains.
  const currentEgress = await detectEgressCidr({ overrideHint: REPAIR_EGRESS_HINT });
  return firewallBlockedHint({
    provider: 'digitalocean',
    boxRef: boxRefFromDropletName(droplet.name, sandboxId),
    entries: decoded.entries,
    staticSources: decoded.staticSources,
    key: localMachineKey(),
    currentEgress,
  });
}

/**
 * Open the ControlMaster (if not already up) and return an SshTargetArgs
 * whose `controlPath` is set to the live master so exec/scp reuse it.
 */
async function ensureLiveTarget(
  sandboxId: string,
  /** The record's address, used with no API call when this host has no token. */
  knownHost?: string,
): Promise<{
  target: SshTargetArgs;
  state: PerBoxState;
  vpsIp: string;
}> {
  const id = Number.parseInt(sandboxId, 10);
  if (!Number.isFinite(id)) {
    throw new Error(`digitalocean: invalid sandboxId ${sandboxId}`);
  }
  // A host with no DigitalOcean token (a teammate's PC on a hub box) cannot
  // ask the API; the address the record carries is the droplet's. The SSH key
  // is the box's own either way.
  const vpsIp =
    knownHost && !readDigitalOceanCredStatus().token
      ? knownHost
      : publicIpv4(await getDropletStrict(id));
  if (!vpsIp) {
    throw new Error(`digitalocean: droplet ${String(id)} has no public IPv4 address`);
  }
  const state = await ensurePerBoxState(sandboxId);
  if (!existsSync(state.identity)) {
    throw new Error(
      `digitalocean: per-box SSH key missing for sandbox ${sandboxId} (expected at ${state.identity}). ` +
        `If this box was created by a different host, you'll need to re-create it on this host.`,
    );
  }
  await ensureTunnel(sandboxId, state, vpsIp);
  const controlPath = tunnels.controlPath(sandboxId);
  return { target: buildSshTarget(state, vpsIp, controlPath), state, vpsIp };
}

export const digitaloceanBackend: CloudBackend = {
  name: 'digitalocean',

  /**
   * The in-box WebProxy binds 8080, not the reserved :80.
   *
   * A DigitalOcean box runs its OWN portless proxy (see `startInBoxPortless`) so
   * `https://<box>.localhost` resolves identically on the host and inside the
   * box. That proxy owns :443 and holds :80 for the http->https redirect, so
   * ctl's WebProxy lost the race for :80 and logged `EADDRINUSE` — leaving
   * `agentbox url` printing a URL that redirected into portless and 404'd,
   * with the box still reporting ready. Docker never hits this: there portless
   * runs on the HOST, and the container's :80 is free.
   *
   * 8080 rather than some other port because vercel and e2b already bind it —
   * one in-box convention across every provider that cannot use :80.
   */
  webProxyPort: 8080,

  async provision(req: CloudProvisionRequest): Promise<CloudHandle> {
    const c = client();
    const onLog = req.onLog ?? (() => {});
    const progress = (s: string) => onLog(`digitalocean: ${s}`);

    // 1. Gate on the base snapshot existing + resolve the image ref.
    await ensureDigitalOceanBaseSnapshot();
    const imageRef = await resolveImageRef(c, req);

    // 1b. Preflight the size + region choice against the live catalog BEFORE
    // creating any billable resources (firewall, SSH key, droplet). A bad
    // `--size s-99vcpu` / `--location atlantis` fails fast here with a clear
    // message instead of a late, opaque API error after cleanup churn.
    // Validate `box.swap` before any billable resource exists.
    const swap = parseSwapSpec(req.swap);
    const size = (req.size && req.size.trim()) || DIGITALOCEAN_DEFAULT_SIZE;
    const region =
      (req.location && req.location.trim()) ||
      req.env?.AGENTBOX_DIGITALOCEAN_REGION ||
      process.env.AGENTBOX_DIGITALOCEAN_REGION ||
      DIGITALOCEAN_DEFAULT_REGION;
    const choice = { size, region };
    // The base snapshot's min_disk_size gates the min plan disk. We only have it
    // for numeric snapshot refs; stock string refs (e.g. `ubuntu-24-04-x64`)
    // skip the disk check (snapshot null).
    const snapshotMeta =
      typeof imageRef === 'number' ? await c.getSnapshot(String(imageRef)) : null;
    const sizeCatalog = await c.listSizes();
    // Name the tier from the RESOLVED image, not from `req.agents`: create falls
    // back to the base when no variant was baked, and a hint that names a
    // variant nobody has cannot be acted on.
    const resolvedVariant = resolvedVariantForImage(readPreparedState(), imageRef);
    validateSizeChoice(choice, sizeCatalog, snapshotMeta, {
      agents: resolvedVariant ? resolvedVariant.split(',') : [],
    });
    const plan = sizeCatalog.find((s) => s.slug === size);

    // The DO Project the box should land in (`box.digitaloceanProject`),
    // resolved from a name-or-id to an id here. This has to be a *preflight* check:
    // DigitalOcean has no project field on droplet-create, so the assignment can
    // only run once the Droplet exists — far too late to tell someone they typed
    // the project name wrong. Unset (the common case) costs no API call.
    const projectWanted = (req.project ?? '').trim();
    let projectId: string | null = null;
    if (projectWanted.length > 0) {
      projectId = resolveProjectChoice(projectWanted, await c.listProjects());
    }

    // 2. Resolve the inbound-access policy (`--inbound` / `box.inbound`) into
    // the firewall's source CIDRs. `locked`/`whitelist` need the host egress IP
    // (env override wins, else detect); `open` (0.0.0.0/0) skips detection.
    const inboundPolicy = parseInboundSpec(req.inbound);
    const egressOverride =
      req.env?.AGENTBOX_DIGITALOCEAN_FIREWALL_SOURCE ??
      process.env.AGENTBOX_DIGITALOCEAN_FIREWALL_SOURCE;
    // This machine's own device entry (see device-allowlist.ts), pinned when the
    // source was set by hand; `open` skips it.
    const self =
      inboundPolicy.mode === 'open'
        ? { entries: [], extraStatic: [] }
        : await createTimeSelf(egressOverride, () =>
            detectDeviceCidrs({ onLog, overrideHint: CREATE_EGRESS_HINT }),
          );
    const firewallSsh: BoxFirewallSsh = {
      staticSources: [...staticInboundSources(inboundPolicy), ...self.extraStatic],
      entries: self.entries,
    };
    progress(
      `firewall inbound: ${describeInbound(inboundPolicy)} -> ${boxFirewallSources(firewallSsh).join(', ')}`,
    );

    // 3. Mint per-box SSH key into a temp dir keyed by a fresh stamp; we
    // rename it into the sandboxId-keyed dir once the droplet id is known.
    const stamp = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    const tempDir = resolvePath(
      process.env.HOME ?? process.cwd(),
      '.agentbox',
      'digitalocean',
      `pending-${stamp}`,
      'ssh',
    );
    const key = await mintSshKey(tempDir, `agentbox-box-${req.name}-${stamp}`);
    const boxTag = `agentbox-${sanitizeTag(req.name)}-${stamp}`;

    let firewallId: string | null = null;
    let dropletId: number | null = null;
    let deviceTags: string[] = [];
    try {
      // 4. Firewall — created with the per-box tag BEFORE the droplet, so
      // DigitalOcean auto-applies it the moment the droplet boots.
      const firewall = await createPerBoxFirewall(c, {
        name: `agentbox-${sanitizeTag(req.name)}-${stamp}`,
        ssh: firewallSsh,
        tag: boxTag,
      });
      firewallId = firewall.id;
      deviceTags = firewall.deviceTags;

      // 5. Cloud-init for the box: vscode user, pubkey, /etc/hosts alias,
      // optional box.env passthrough from req.env. The relay/bridge secrets are
      // stripped here (cloud-init writes box.env 0644) and reach the in-box ctl
      // via the daemon's 0600 relay.env / process env instead.
      const boxEnv = cloudInitBoxEnv(req.env);
      const cloudInit = generateBoxCloudInit({
        sshPubkey: key.publicKey,
        boxName: req.name,
        boxEnv: Object.keys(boxEnv).length > 0 ? boxEnv : undefined,
        swap,
      });

      // 6. Create the droplet (tagged so the firewall applies). Map late DO
      // provision errors (droplet limit, out-of-capacity) to actionable
      // guidance while preserving the original.
      progress(
        `creating droplet '${req.name}' from image ${String(imageRef)} (${size} / ${region})`,
      );
      let created;
      try {
        created = await withDigitalOceanRetry(
          { method: 'createDroplet', retryOnAmbiguous: false, attemptTimeoutMs: 120_000 },
          () =>
            c.createDroplet({
              name: `agentbox-${sanitizeTag(req.name)}-${stamp}`,
              region,
              size,
              image: imageRef,
              user_data: cloudInit,
              // + the device entries (see firewall.ts): the droplet carries them.
              tags: [boxTag, 'agentbox', ...deviceTags],
              ipv6: false,
            }),
        );
      } catch (createErr) {
        throw mapDigitalOceanProvisionError(createErr, choice);
      }
      dropletId = created.droplet.id;
      progress(`droplet ${String(dropletId)} created; waiting for it to boot`);

      // 6b. Place the droplet in its DO Project. DigitalOcean has no project field
      // on droplet-create, so this can only happen now — which means it can fail on
      // a droplet that is otherwise perfectly good. Best-effort by design: a box
      // that works but sits in the wrong project is a cosmetic/billing annoyance,
      // whereas throwing here would hit the catch below and tear the whole box down.
      // The project *name* was already validated in the preflight, so anything that
      // fails here is a live API problem, not a typo.
      if (projectId !== null) {
        try {
          await c.assignProjectResources(projectId, [`do:droplet:${String(dropletId)}`]);
          progress(`droplet ${String(dropletId)} assigned to project ${projectWanted}`);
        } catch (assignErr) {
          onLog(
            `digitalocean: WARN — could not assign droplet ${String(dropletId)} to project ` +
              `${projectWanted} (continuing; it stays in the account's default project): ` +
              `${assignErr instanceof Error ? assignErr.message : String(assignErr)}`,
          );
        }
      }

      // 7. Poll until the droplet is active AND has a public IPv4 (DigitalOcean
      // returns neither at create time).
      const droplet = await pollUntil(
        `droplet ${String(dropletId)} active`,
        async () => {
          const d = await c.getDroplet(dropletId as number);
          return d && d.status === 'active' && publicIpv4(d) ? d : null;
        },
        { deadlineMs: PROVISION_DROPLET_DEADLINE_MS, intervalMs: 3_000, maxIntervalMs: 10_000 },
      );
      const vpsIp = publicIpv4(droplet);
      if (!vpsIp) {
        throw new Error(`digitalocean: droplet ${String(dropletId)} came up without a public IPv4`);
      }
      progress(`droplet ${String(dropletId)} at ${vpsIp}; waiting for ssh`);

      // 8. Move the freshly-minted key into the sandboxId-keyed final dir.
      const sandboxId = String(dropletId);
      const state = await ensurePerBoxState(sandboxId);
      await rename(key.privatePath, state.identity);
      await rename(key.publicPath, `${state.identity}.pub`);
      await rm(key.dir, { recursive: true, force: true });
      const pendingParent = resolvePath(key.dir, '..');
      await rm(pendingParent, { recursive: true, force: true });

      // 9. Wait for sshd to accept the new key.
      const up = await waitForSsh(buildSshTarget(state, vpsIp), PROVISION_SSH_DEADLINE_MS);
      if (!up) {
        throw new Error(
          `digitalocean: ssh on ${vpsIp} did not come up within ${String(PROVISION_SSH_DEADLINE_MS / 1000)}s; ` +
            `the droplet has been deleted. This is usually transient — just retry the create. ` +
            `If it keeps failing, check that your host's egress IP is stable (the box firewall is ` +
            `locked to it, so a mid-provision IP change blocks ssh).`,
        );
      }

      // 10. Open ControlMaster.
      await ensureTunnel(sandboxId, state, vpsIp);
      progress('ssh up; ControlMaster open');

      // Report the real resources for the chosen plan (DO reports memory in MB;
      // the cloud scaffold's `provisioned …` log line + the box record read
      // these). `plan` is present whenever the size validated against the
      // catalog above.
      // Where it actually is, for display: the droplet's own region, else the
      // one asked for with the default applied. Not `location`, which a clone
      // replays: a default placement must not pin the clone to this region.
      const landed = droplet.region?.slug || region;
      return plan
        ? {
            sandboxId,
            landedLocation: landed,
            landedSize: size,
            inbound: inboundPolicy,
            publicHost: vpsIp,
            resources: {
              cpu: plan.vcpus,
              memory: Math.round(plan.memory / 1024),
              disk: plan.disk,
            },
          }
        : {
            sandboxId,
            landedLocation: landed,
            landedSize: size,
            inbound: inboundPolicy,
            publicHost: vpsIp,
          };
    } catch (err) {
      // Cleanup on failure: droplet + firewall + temp ssh dir.
      if (dropletId !== null) {
        progress(`cleanup — deleting droplet ${String(dropletId)} after provision failure`);
        try {
          await c.deleteDroplet(dropletId);
        } catch (cleanupErr) {
          onLog(
            `digitalocean: WARN — failed to delete droplet ${String(dropletId)}; check the DigitalOcean dashboard. ${
              cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
            }`,
          );
        }
      }
      if (firewallId !== null) {
        try {
          await deletePerBoxFirewall(c, firewallId, { tags: [boxTag, ...deviceTags] });
        } catch {
          // best-effort
        }
      }
      try {
        if (existsSync(key.dir)) await rm(key.dir, { recursive: true, force: true });
        if (dropletId !== null) {
          const finalDir = perBoxDir(String(dropletId));
          if (existsSync(finalDir)) await rm(finalDir, { recursive: true, force: true });
        }
      } catch {
        // best-effort
      }
      throw err;
    }
  },

  async get(sandboxId: string): Promise<CloudHandle | null> {
    const id = Number.parseInt(sandboxId, 10);
    if (!Number.isFinite(id)) return null;
    const droplet = await client().getDroplet(id);
    // Report the live IP: it can change across a stop/start, and the resume
    // re-registration re-publishes it for PC adoption.
    return droplet ? { sandboxId, publicHost: publicIpv4(droplet) } : null;
  },

  async list(): Promise<CloudSandboxSummary[]> {
    const droplets = await client().listDroplets({ tag_name: 'agentbox' });
    return droplets.map((d) => ({
      sandboxId: String(d.id),
      name: d.name,
      createdAt: d.created_at,
      state: mapState(d.status),
    }));
  },

  async start(h: CloudHandle): Promise<void> {
    const id = Number.parseInt(h.sandboxId, 10);
    const c = client();
    const action = await c.powerOn(id);
    await waitAction(c, action.id, `droplet ${h.sandboxId} power_on`, ACTION_DEADLINE_MS);
    // The action completing implies `active`, but sshd accepts connections a
    // little later — wait for it so the provider's relaunch exec doesn't hit
    // `Connection refused`. Mirrors the provision flow.
    const droplet = await pollUntil(
      `droplet ${h.sandboxId} active`,
      async () => {
        const d = await c.getDroplet(id);
        return d && d.status === 'active' && publicIpv4(d) ? d : null;
      },
      { deadlineMs: ACTION_DEADLINE_MS, intervalMs: 2_000, maxIntervalMs: 8_000 },
    );
    const vpsIp = publicIpv4(droplet);
    if (!vpsIp) {
      throw new Error(`digitalocean: droplet ${h.sandboxId} has no public IPv4 after start`);
    }
    const state = await ensurePerBoxState(h.sandboxId);
    const up = await waitForSsh(buildSshTarget(state, vpsIp), PROVISION_SSH_DEADLINE_MS);
    if (!up) {
      throw new Error(
        `digitalocean: ssh on ${vpsIp} did not come up within ${String(PROVISION_SSH_DEADLINE_MS / 1000)}s after start. ` +
          `This is usually transient — retry (\`agentbox start\` / \`agentbox recover\`). If it persists, check ` +
          `that your host's egress IP is stable (the box firewall is locked to it, so an IP change blocks ssh).`,
      );
    }
  },

  async stop(h: CloudHandle): Promise<void> {
    const id = Number.parseInt(h.sandboxId, 10);
    const c = client();
    // Try graceful shutdown first; fall back to hard power-off on timeout.
    try {
      const action = await c.shutdown(id);
      await waitAction(c, action.id, `droplet ${h.sandboxId} shutdown`, 90_000);
    } catch {
      const action = await c.powerOff(id);
      await waitAction(c, action.id, `droplet ${h.sandboxId} power_off`, ACTION_DEADLINE_MS);
    }
    await tunnels.close(h.sandboxId);
  },

  async pause(h: CloudHandle): Promise<void> {
    // DigitalOcean has no archive primitive. Pause ≡ stop (power off).
    await this.stop(h);
  },

  async resume(h: CloudHandle): Promise<void> {
    await this.start(h);
  },

  async setInbound(h: CloudHandle, policy: InboundPolicy): Promise<{ sources: string[] }> {
    // Apply an inbound-access policy to the box's firewall (`agentbox inbound`).
    // `locked`/`whitelist` also refresh this machine's entry (unless pinned to a
    // hand-set source); `open` skips egress detection.
    const c = client();
    const id = Number.parseInt(h.sandboxId, 10);
    const droplet = await getDropletStrict(id);
    const fw = await findFirewallForDroplet(c, id, droplet.tags ?? []);
    if (!fw) {
      throw new Error(`digitalocean: no per-box firewall found for droplet ${h.sandboxId}`);
    }
    // The static part becomes exactly the policy's and every source no real
    // machine owns (`legacy`, an old world-open CIDR) is dropped, so `inbound
    // locked` really locks; other machines' entries survive.
    const current = decodeBoxFirewall(fw, droplet.tags ?? [], staticInboundSources(h.inbound));
    let self: DeviceAllowEntry | undefined;
    const mine = current.entries.find((e) => e.key === localMachineKey());
    if (policy.mode !== 'open' && !mine?.pinned) {
      self = selfDeviceEntry(await detectDeviceCidrs({ overrideHint: INBOUND_EGRESS_HINT }));
    }
    const next: BoxFirewallSsh = withInboundPolicy(current, staticInboundSources(policy), self);
    await writeBoxFirewall(c, fw, { id, tags: droplet.tags ?? [] }, next);
    return { sources: boxFirewallSources(next) };
  },

  async repairReachability(h: CloudHandle): Promise<{ changed: boolean; detail?: string }> {
    // Make sure THIS machine's current egress is in the box firewall, adding or
    // replacing only its own entry — other machines' entries are carried over,
    // so attaching from a second PC never locks the first one out. Called on a
    // connection-establishment failure and by the relay's egress watcher on an
    // IP change. `open` firewalls are already reachable → no-op. API errors
    // propagate (the watcher must not record a failed read as healed).
    const policy: InboundPolicy = h.inbound ?? { mode: 'locked', sources: [] };
    if (policy.mode === 'open') {
      return {
        changed: false,
        detail: 'firewall: open to the world (inbound open); nothing to add',
      };
    }
    const cidrs = await detectDeviceCidrs({ overrideHint: REPAIR_EGRESS_HINT });
    return ensureSelfOnFirewall(h.sandboxId, policy, cidrs);
  },

  async destroy(h: CloudHandle): Promise<void> {
    const id = Number.parseInt(h.sandboxId, 10);
    await tunnels.close(h.sandboxId);
    const c = client();
    // Discover the per-box firewall via the droplet's tags BEFORE we delete
    // the droplet (after deletion the droplet_ids match is gone).
    let firewallId: string | undefined;
    let firewallTags: readonly string[] | undefined;
    try {
      const droplet = await c.getDroplet(id);
      if (droplet) {
        const fw = await findFirewallForDroplet(c, id, droplet.tags);
        firewallId = fw?.id;
        // The firewall carries only the unique per-box tag (never the shared
        // `agentbox` tag) plus its own device tags (box-unique by their
        // discriminator), so this is the safe set to delete alongside it.
        // Plus this box's device-entry tags on the droplet (box-unique too).
        firewallTags = fw
          ? [...fw.tags, ...droplet.tags.filter((t) => t.startsWith(DEVICE_TAG_PREFIX))]
          : undefined;
      }
    } catch {
      // ignore — we'll still try to delete the droplet
    }
    try {
      await c.deleteDroplet(id);
    } catch (err) {
      if (
        !(
          err instanceof DigitalOceanApiError &&
          (err.statusCode === 404 || err.code === 'not_found')
        )
      ) {
        throw err;
      }
    }
    if (firewallId) {
      await deletePerBoxFirewall(c, firewallId, { tags: firewallTags });
    }
    const dir = perBoxDir(h.sandboxId);
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  },

  async state(h: CloudHandle): Promise<CloudState> {
    const id = Number.parseInt(h.sandboxId, 10);
    const d = await client().getDroplet(id);
    return d ? mapState(d.status) : 'missing';
  },

  async exec(h, cmd, opts): Promise<CloudExecResult> {
    const { target } = await ensureLiveTarget(h.sandboxId, h.publicHost);
    const argv = [
      ...sshOptArgs(target),
      `${target.user}@${target.host}`,
      bashScript(opts?.cwd ? `cd ${shellQuote(opts.cwd)} && ${cmd}` : cmd),
    ];
    const res = await execa('ssh', argv, {
      reject: false,
      timeout: opts?.attemptTimeoutMs ?? 120_000,
      env: { ...process.env, ...(opts?.env ?? {}) },
    });
    return {
      exitCode: typeof res.exitCode === 'number' ? res.exitCode : 1,
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      stderr: typeof res.stderr === 'string' ? res.stderr : '',
    };
  },

  async uploadFile(h, localPath, remotePath): Promise<void> {
    const { target } = await ensureLiveTarget(h.sandboxId, h.publicHost);
    const argv = [...sshOptArgs(target), localPath, `${target.user}@${target.host}:${remotePath}`];
    const res = await execa('scp', argv, { reject: false, timeout: 300_000 });
    if (res.exitCode !== 0) {
      throw new Error(
        `digitalocean: scp upload failed (exit ${String(res.exitCode)}): ${res.stderr || ''}`,
      );
    }
  },

  async downloadFile(h, remotePath, localPath): Promise<void> {
    const { target } = await ensureLiveTarget(h.sandboxId, h.publicHost);
    const argv = [...sshOptArgs(target), `${target.user}@${target.host}:${remotePath}`, localPath];
    const res = await execa('scp', argv, { reject: false, timeout: 300_000 });
    if (res.exitCode !== 0) {
      throw new Error(
        `digitalocean: scp download failed (exit ${String(res.exitCode)}): ${res.stderr || ''}`,
      );
    }
  },

  async listFiles(h, remoteDir): Promise<CloudFileEntry[]> {
    const res = await this.exec(
      h,
      `find ${shellQuote(remoteDir)} -mindepth 1 -maxdepth 1 -printf '%f\\t%y\\n'`,
    );
    if (res.exitCode !== 0) return [];
    return res.stdout
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map((line) => {
        const [name, kind] = line.split('\t');
        return { name: name ?? line, isDir: kind === 'd' };
      });
  },

  async previewUrl(h, port): Promise<CloudPreviewUrl> {
    await ensureLiveTarget(h.sandboxId, h.publicHost);
    const localPort = await tunnels.forward(h.sandboxId, port);
    // Plain loopback URL — the SSH local forward is already auth-gated by the
    // tunnel. The cloud-provider layer adds the Portless alias.
    return { url: `http://127.0.0.1:${String(localPort)}` };
  },

  async signedPreviewUrl(h, port, _ttl): Promise<CloudPreviewUrl> {
    void _ttl;
    return this.previewUrl(h, port);
  },

  async refreshPreviewUrl(h, port): Promise<CloudPreviewUrl> {
    // Tear down the (likely dead) ControlMaster + cached `-L` forwards and
    // re-open from scratch. Called by the host poller after ECONNREFUSED on
    // the local port (host sleep/wake, network blip).
    const { state, vpsIp } = await ensureLiveTarget(h.sandboxId, h.publicHost);
    await tunnels.refresh({
      boxId: h.sandboxId,
      vpsHost: vpsIp,
      identity: state.identity,
    });
    const localPort = await tunnels.forward(h.sandboxId, port);
    return { url: `http://127.0.0.1:${String(localPort)}` };
  },

  async startInBoxPortless(h, opts): Promise<void> {
    // Bring up a `portless` proxy inside the droplet mirroring the host's mode
    // so `<boxName>.localhost:<P>` resolves identically on both sides. The
    // `portless` CLI is baked into the base snapshot by install-box.sh.
    // Idempotent + best-effort. Mirrors the Hetzner backend.
    const tlsFlag = opts.tls ? '' : '--no-tls';
    const startCmd = `sudo portless proxy start ${tlsFlag} -p ${String(opts.proxyPort)}`.replace(
      /\s+/g,
      ' ',
    );
    const aliasCmd = `sudo portless alias ${shellQuote(opts.boxName)} ${String(opts.webPort)}`;
    const cmds = [startCmd, aliasCmd];
    if (opts.tls) {
      cmds.push(
        // Where the CA landed depends on whether the VPS's sudo resets HOME:
        // `sudo portless proxy start` wrote it under /root on some images and
        // under the box user's home on others (measured on DigitalOcean, where
        // the /root-only lookup left NODE_EXTRA_CA_CERTS pointing at nothing and
        // every in-box node process warning "Ignoring extra certs"). Try both.
        `sudo sh -c 'for ca in /root/.portless/ca.pem /home/${VPS_USER}/.portless/ca.pem; do if [ -r "$ca" ]; then agentbox-portless-trust "$ca" >/dev/null 2>&1; break; fi; done' || true`,
        `echo 'export NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/agentbox-portless-ca.crt' | sudo tee /etc/profile.d/agentbox-portless-ca.sh >/dev/null || true`,
      );
    }
    await this.exec(h, cmds.join('; '));
  },

  async attachArgv(h): Promise<string[]> {
    const { target } = await ensureLiveTarget(h.sandboxId, h.publicHost);
    // Reuse the ControlMaster via `-S <sock>` — no new auth handshake. Callers
    // append `-t '<cmd>'` in the `buildAttach` helper.
    return ['ssh', ...sshOptArgs(target), `${target.user}@${target.host}`];
  },

  async createSnapshot(h, name): Promise<void> {
    const id = Number.parseInt(h.sandboxId, 10);
    const c = client();
    // The image is taken of the live disk, so writes still in the page cache
    // are silently missing from it. A powered-off box has nothing to flush (and
    // no SSH); any other box that can't be flushed is refused, because a
    // checkpoint missing files looks exactly like a good one.
    if ((await this.state(h)) !== 'paused') {
      const flush = await this.exec(h, 'sudo sync', { attemptTimeoutMs: FLUSH_TIMEOUT_MS });
      if (flush.exitCode !== 0) {
        throw new Error(
          `digitalocean: could not flush the box's disk before the checkpoint ` +
            `(exit ${String(flush.exitCode)}${flush.stderr.trim() ? `: ${flush.stderr.trim()}` : ''}); ` +
            'refusing to capture it, recent files could be missing. ' +
            'Retry, or stop the box and checkpoint it while it is off.',
        );
      }
    }
    const action = await withDigitalOceanRetry(
      { method: 'snapshotDroplet', retryOnAmbiguous: false, attemptTimeoutMs: 120_000 },
      () => c.snapshotDroplet(id, name),
    );
    await waitAction(c, action.id, `droplet ${h.sandboxId} snapshot`, SNAPSHOT_DEADLINE_MS);
  },

  async deleteSnapshot(name): Promise<void> {
    const c = client();
    const snap = (await c.listSnapshots()).find((s) => s.name === name);
    if (!snap) return;
    try {
      await c.deleteSnapshot(snap.id);
    } catch (err) {
      if (
        err instanceof DigitalOceanApiError &&
        (err.statusCode === 404 || err.code === 'not_found')
      )
        return;
      throw err;
    }
  },
};

/** Exposed for the CLI's `firewall sync` / `show` subcommands. */
export { tunnels as _digitaloceanTunnels };
