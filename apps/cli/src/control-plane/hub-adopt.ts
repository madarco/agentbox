/**
 * `agentbox hub adopt <box>` — materialize a local `BoxRecord` for a box that
 * lives in the control box's registry (created from the web UI or `--via-hub`).
 *
 * With a control box configured the PC is a thin client: the control box is the
 * source of truth for cloud boxes, and the local `state.json` record is a
 * materialized cache. Adoption is what writes that cache — without it a
 * hub-created box can't be resolved by name at all, because every direct PC↔box
 * command (`attach`, `cp`, `download`, `url`, `screen`, `destroy`) goes
 * `resolveBoxOrExit` → `readState` → provider.
 *
 * The ref is resolved server-side (the hub's `GET /api/v1/boxes?ref=`), so this
 * takes an already-resolved {@link HubApiBox}. Everything needed to rebuild the
 * record rides on that NON-SECRET payload (provider, sandbox id, public VM host,
 * image, web port, agent, branch, origin URL); secrets (relay/bridge/preview
 * tokens) are re-minted host-side by `registrationToBoxRecord`'s `freshToken`.
 * The per-box SSH key material comes from custody (`boxes/<sandboxId>/ssh/`) via
 * `downloadBoxSshKeys`.
 *
 * Kept free of command-layer concerns (logging, exit codes, config reads) so it
 * is unit-testable with a plain box object + a fake custody client + a temp HOME.
 */
import { execa } from 'execa';
import {
  aliasesHeldByOthers,
  boxLinksResolveOnThisMachine,
  withAdoptedLinkFields,
  type BoxRecord,
} from '@agentbox/core';
import { agentsRejectProxyHeaders, readState, repoKeyAtEdge } from '@agentbox/sandbox-core';
import { generateRelayToken, recordBox } from '@agentbox/sandbox-docker';
import { allocateProjectIndex } from '@agentbox/sandbox-core';
import { registrationToBoxRecord } from '@agentbox/relay';
import type { BoxRegistration } from '@agentbox/relay';
import type { CustodyClient } from './custody-client.js';
import type { HubApiBox } from './hub-api-client.js';
import { downloadBoxSshKeys } from './hub-pull.js';

export interface HubAdoptArgs {
  /** The box as `GET /api/v1/boxes?ref=` resolved it (a single, unique match). */
  box: HubApiBox;
  /**
   * Custody client for the per-box SSH keys. Optional: a thin client without an
   * admin token can still adopt the record (and drive `url`), it just can't pull
   * SSH keys — the box is then flagged `sshKeysMissing` for SSH providers.
   */
  custody?: CustodyClient;
  /** The control-plane base URL, persisted on the record's cloud fields. */
  controlPlaneUrl: string;
  /** cwd for origin-URL project matching. Defaults to `process.cwd()`. */
  cwd?: string;
  log?: (line: string) => void;
}

export interface HubAdoptResult {
  record: BoxRecord;
  /** Basenames of SSH key files pulled from custody (empty for e2b/vercel). */
  sshFiles: string[];
  /** Local project the box's origin URL matched, when any. */
  projectRoot?: string;
  /** True when an existing local record was refreshed rather than created. */
  refreshed: boolean;
  /**
   * True when the box needs a per-box SSH key (the record has an `identityFile`)
   * but custody had none. The box is adopted and `url` works, but `attach`/`cp`
   * will fail until the key is there.
   */
  sshKeysMissing?: boolean;
}

/** Thrown when the ref matches no registration on the control box. */
export class HubBoxNotFoundError extends Error {
  constructor(ref: string) {
    super(`no box matching '${ref}' is registered on the control box`);
    this.name = 'HubBoxNotFoundError';
  }
}

/** A repo's `origin` remote URL, or undefined when it isn't a repo / has none. */
async function readOriginUrl(dir: string): Promise<string | undefined> {
  const r = await execa('git', ['-C', dir, 'remote', 'get-url', 'origin'], { reject: false });
  const url = (r.stdout ?? '').trim();
  return r.exitCode === 0 && url.length > 0 ? url : undefined;
}

/** Absolute path of the repo root containing `dir`, or undefined. */
async function readRepoRoot(dir: string): Promise<string | undefined> {
  const r = await execa('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { reject: false });
  const root = (r.stdout ?? '').trim();
  return r.exitCode === 0 && root.length > 0 ? root : undefined;
}

/**
 * Find the local checkout for a hub box's origin URL: the cwd's repo first,
 * then any other project already in state with the same origin. Returns the
 * project root, or undefined when this PC has no clone of the repo (the box is
 * still adoptable — it just shows under `ls -g` only).
 */
async function matchLocalProject(
  originUrl: string | undefined,
  cwd: string,
  state: { boxes: BoxRecord[] },
): Promise<string | undefined> {
  if (!originUrl) return undefined;
  // Both sides through this machine's ssh config: the box's origin may be
  // spelled with an alias, and so may the local clone's.
  const want = await repoKeyAtEdge(originUrl);
  if (!want) return undefined;
  const cwdOrigin = await readOriginUrl(cwd).catch(() => undefined);
  if (cwdOrigin && (await repoKeyAtEdge(cwdOrigin)) === want) {
    const root = await readRepoRoot(cwd).catch(() => undefined);
    if (root) return root;
  }
  // Fall back to the project roots of boxes already in state: a repo we've
  // created a box from before is a clone we know the path of.
  const seen = new Set<string>();
  for (const b of state.boxes) {
    const root = b.projectRoot;
    if (!root || seen.has(root)) continue;
    seen.add(root);
    const origin = await readOriginUrl(root).catch(() => undefined);
    if (origin && (await repoKeyAtEdge(origin)) === want) return root;
  }
  return undefined;
}

/**
 * Build a {@link BoxRegistration} from the hub's NON-SECRET box payload so the
 * shared `registrationToBoxRecord` can rebuild the record. `token` is a freshly
 * minted relay token — `registrationToBoxRecord` uses it only for a first
 * adoption (an existing local record's token wins on refresh), so it never
 * disturbs a running box's live token. The box's `branch` becomes the worktree
 * branch (`registrationToBoxRecord` reads only `worktrees[0].branch`, then falls
 * back to `agentbox/<name>`); the container path/host repo are placeholders it
 * ignores (it derives its own from `projectRoot`).
 */
export function hubBoxToRegistration(box: HubApiBox, freshToken: () => string): BoxRegistration {
  return {
    boxId: box.id,
    token: freshToken(),
    name: box.name ?? box.id,
    registeredAt: '',
    kind: box.provider === 'docker' ? 'docker' : 'cloud',
    backend: box.provider,
    sandboxId: box.sandboxId,
    createdAt: box.createdAt !== undefined ? new Date(box.createdAt).toISOString() : undefined,
    projectIndex: box.projectIndex,
    worktrees: payloadWorktrees(box),
    originUrl: box.originUrl ?? undefined,
    publicHost: box.publicHost,
    ...(box.sandboxClass ? { sandboxClass: box.sandboxClass } : {}),
    image: box.image,
    webPort: box.webPort,
    // `agents` first: the hub's `lastAgent` keeps only TUI agents (openclaw is normalised away), and a
    // box adopted without it looks agentless here (no gateway on start).
    agent: box.agents?.find((a) => a !== 'none') ?? box.lastAgent ?? undefined,
    // Without it an adopted forward box's agent would start unproxied.
    ...(box.llmProxy ? { llmProxy: { ...box.llmProxy } } : {}),
    // And a relaunch from this PC follows the create-time skip-permissions choice.
    ...(box.skipPermissions ? { skipPermissions: { ...box.skipPermissions } } : {}),
    ...(box.remoteControl ? { remoteControl: { ...box.remoteControl } } : {}),
  };
}

/**
 * The worktrees a payload names: every repo of a box with several (primary
 * first, as `registrationToBoxRecord` takes the root or the first), else the
 * one at /workspace on `branch`.
 */
function payloadWorktrees(box: HubApiBox): BoxRegistration['worktrees'] {
  if (box.repos && box.repos.length > 1) {
    const ordered = [...box.repos].sort((a, b) => Number(b.primary ?? 0) - Number(a.primary ?? 0));
    return ordered.map((r) => ({
      containerPath: r.path === '.' ? '/workspace' : `/workspace/${r.path}`,
      hostMainRepo: '',
      branch: r.branch,
      ...(r.repoKey ? { repoKey: r.repoKey } : {}),
    }));
  }
  return box.branch
    ? [{ containerPath: '/workspace', hostMainRepo: '', branch: box.branch }]
    : undefined;
}

/**
 * The link fields an SSH-forward box (hetzner, DO) needs on this machine, whose
 * hub opens its web and VNC URLs over its own forward: the Portless aliases a
 * create registers and the payload's `vncEnabled`. The VNC password is not in
 * the payload; this machine's hub reads it off the control box's viewer URL on
 * the first desktop click (`prepareAdoptedLinks`). Any other box is returned as is.
 */
export function adoptedLinkFields(
  record: BoxRecord,
  box: Pick<HubApiBox, 'vncEnabled'>,
  existing?: BoxRecord,
  others: readonly BoxRecord[] = [],
): BoxRecord {
  if (!boxLinksResolveOnThisMachine(record)) return record;
  // A refresh keeps what this machine already settled: its routes, and the VNC
  // password its hub learned (the registration rebuild carries none of them).
  const kept: BoxRecord = {
    ...record,
    ...pickDefined(existing, [
      'portlessAlias',
      'portlessVncAlias',
      'vncEnabled',
      'vncContainerPort',
      'vncPassword',
    ]),
  };
  return withAdoptedLinkFields(kept, {
    ...(box.vncEnabled === undefined ? {} : { vncEnabled: box.vncEnabled }),
    rejectsProxyHeaders: agentsRejectProxyHeaders(record.agents),
    takenAliases: aliasesHeldByOthers(others, record.id),
  });
}

function pickDefined<K extends keyof BoxRecord>(
  from: BoxRecord | undefined,
  keys: readonly K[],
): Partial<Pick<BoxRecord, K>> {
  const out: Partial<Pick<BoxRecord, K>> = {};
  if (!from) return out;
  for (const k of keys) if (from[k] !== undefined) out[k] = from[k];
  return out;
}

/**
 * Rebuild a local `BoxRecord` from a resolved hub box, download its SSH key
 * material from custody, and persist it to `state.json`.
 *
 * Idempotent: re-adopting an already-local box refreshes the cached record from
 * the payload while preserving the fields only the PC knows (its id, so status
 * paths stay stable, its live tokens, and any project linkage already resolved).
 */
export async function adoptHubBox(args: HubAdoptArgs): Promise<HubAdoptResult> {
  const log = args.log ?? (() => {});
  const cwd = args.cwd ?? process.cwd();

  const box = args.box;
  const reg = hubBoxToRegistration(box, generateRelayToken);
  const sandboxId = reg.sandboxId ?? reg.boxId;

  const state = await readState();
  // Re-adopt keeps the existing local identity: the relay writes status.json
  // under a path keyed by the box id + project index, so minting a new id on
  // every refresh would orphan the box's status.
  // Identity only — sandbox id or box id. A NAME match is not identity: names
  // are not unique across providers, so adopting a hub box called `foo` would
  // have overwritten an unrelated local (e.g. docker) box called `foo` with
  // cloud fields, corrupting the record for a different box entirely.
  const existing = state.boxes.find(
    (b) =>
      (b.cloud?.sandboxId !== undefined && b.cloud.sandboxId === sandboxId) || b.id === reg.boxId,
  );

  const projectRoot = existing?.projectRoot ?? (await matchLocalProject(reg.originUrl, cwd, state));
  const projectIndex =
    existing?.projectIndex ?? (projectRoot ? allocateProjectIndex(state, projectRoot) : undefined);

  // One source of truth for registration → record reconstruction, shared with
  // the control box's own `hydrateRegisteredBox` (@agentbox/relay). The PC-only
  // concerns — which local project the box maps to, its per-project index, and
  // the SSH-key download below — stay here.
  const rebuilt: BoxRecord = registrationToBoxRecord(reg, {
    controlPlaneUrl: args.controlPlaneUrl,
    existing,
    projectRoot,
    projectIndex,
    freshToken: generateRelayToken,
  });
  // The payload carries no per-repo origin; a record that has one keeps it.
  const withOrigins: BoxRecord = rebuilt.gitWorktrees
    ? {
        ...rebuilt,
        gitWorktrees: rebuilt.gitWorktrees.map((w) => {
          const had = existing?.gitWorktrees?.find((e) => e.containerPath === w.containerPath);
          return !w.originUrl && had?.originUrl ? { ...w, originUrl: had.originUrl } : w;
        }),
      }
    : rebuilt;
  const record = adoptedLinkFields(withOrigins, box, existing, state.boxes);

  // Key material: only providers that mint a keypair (hetzner/DO) have any.
  // Detected by what's actually in custody rather than by provider name, so a
  // new SSH provider needs no change here.
  //
  // Pass the provider + key we already resolved rather than the raw ref: letting
  // the download re-resolve it meant a sandbox-id ref landed the keys in a
  // different dir than the `identityFile` we just recorded.
  // No custody client (a thin client without an admin token) → adopt the record
  // without keys; SSH providers are then flagged `sshKeysMissing` below.
  const sshFiles = args.custody
    ? await downloadBoxSshKeys({
        custody: args.custody,
        provider: reg.backend,
        key: sandboxId,
      }).catch(() => [])
    : [];
  if (sshFiles.length > 0) {
    log(`pulled ${String(sshFiles.length)} SSH key file(s) for ${reg.name}`);
  }
  // A box we just gave an `identityFile` but no key for is adopted-but-unusable:
  // `attach`/`cp` would fail later on a missing-key ssh error rather than here,
  // where we know why. The record is still worth writing (`url` works, and the
  // key can be fetched later), so this is reported, not thrown.
  const sshKeysMissing = record.ssh?.identityFile !== undefined && sshFiles.length === 0;
  if (sshKeysMissing) {
    log(
      `WARN: no SSH key material in custody for ${reg.name} (boxes/${sandboxId}/ssh) — ` +
        `attach / cp will not work until it is there. Try \`agentbox hub pull ${reg.name}\`.`,
    );
  }

  await recordBox(record);
  return { record, sshFiles, projectRoot, refreshed: existing !== undefined, sshKeysMissing };
}
