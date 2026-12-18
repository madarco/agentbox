/**
 * Rebuild a drivable `BoxRecord` from a control-box `BoxRegistration`.
 *
 * The single source of truth for "registration → record" reconstruction, used by
 * BOTH sides of the control-plane topology:
 *   - the PC's `agentbox hub adopt` (materializes the record into the PC's
 *     `state.json` so direct PC↔box commands resolve the box), and
 *   - the control box's own hub backend (`hydrateRegisteredBox`), which drives a
 *     box it knows only from its Store registration — created on a PC / another
 *     host — so `/api/v1` lifecycle, git, and REAL destroy work on it, not just a
 *     state reap.
 *
 * Everything needed rides on the registration (the adoption material added by the
 * plane-register enrichment): provider, sandbox id, public VM host, image, web
 * port, agent, branch, origin URL, bridge/preview tokens. Host-specific concerns
 * stay with the caller: which LOCAL project the box maps to (PC only — the
 * control box has no local clone), SSH-key material (downloaded from custody over
 * HTTP on the PC, read from the local FS store on the control box), and the token
 * generator used for the relay/bridge fallbacks.
 *
 * Kept pure (no fs, no network) so both callers layer their own IO around it.
 */
import {
  isServiceAgent,
  ownerStampOf,
  type BoxRecord,
  type GitWorktreeRecord,
  type SshTargetRecord,
} from '@agentbox/core';
import { boxSshDirForProvider, findAgentSpec } from '@agentbox/sandbox-core';
import { dirname, join } from 'node:path';
import type { BoxRegistration, BoxWorktree } from './types.js';
import { primaryWorktree } from './worktree.js';

/** Box user on every cloud provider's image (the agent never runs as root). */
const BOX_SSH_USER = 'vscode';

export interface RegistrationToRecordOptions {
  /** The control-plane base URL, persisted on the record's cloud fields. */
  controlPlaneUrl: string;
  /**
   * A local record for the same box, when re-adopting: its id/project linkage
   * and live tokens are preserved so status paths stay stable and a refresh
   * never re-mints tokens already injected in the running box.
   */
  existing?: BoxRecord;
  /**
   * Absolute host path of the LOCAL checkout the box maps to. Set only when a
   * clone is present (the PC path); on the control box there is none, so git
   * worktree bookkeeping is left off (the registration's `hostMainRepo` is the
   * control box's create-time temp clone, deleted after create — carrying it
   * over would point host-side git RPCs at a path that doesn't exist).
   */
  projectRoot?: string;
  /** 1-based per-project box index, when the caller resolved one. */
  projectIndex?: number;
  /** Fallback token generator for the relay/bridge tokens (e.g. `generateRelayToken`). */
  freshToken: () => string;
}

/**
 * The agents a registration says its box runs, or undefined when it never said
 * (an agentless box, or `'none'`). Feeds `agents.list`: a `surface: 'service'`
 * agent's units go only to a box that names it, so undefined means NO service
 * agent (see `buildAgentDescriptors`). Every registration of an existing box
 * must therefore send `registrationFromRecord(record)`.
 */
export function registrationAgents(
  reg: Pick<BoxRegistration, 'agent' | 'agents'>,
): readonly string[] | undefined {
  const all = (reg.agents ?? []).filter((a) => a.length > 0 && a !== 'none');
  if (reg.agent && reg.agent !== 'none' && !all.includes(reg.agent)) all.unshift(reg.agent);
  return all.length > 0 ? all : undefined;
}

/** Same answer from a BoxRecord: `agents` as created, else the last agent that ran. */
export function recordAgents(
  box: Pick<BoxRecord, 'agents' | 'lastAgent'>,
): readonly string[] | undefined {
  if (box.agents && box.agents.length > 0) return box.agents;
  return box.lastAgent ? [box.lastAgent] : undefined;
}

/** Narrow a registration's free-form agent string to the record's union. */
export function normalizeRegistrationAgent(agent: string | undefined): BoxRecord['lastAgent'] {
  if (agent === undefined) return undefined;
  const spec = findAgentSpec(agent);
  return spec && !isServiceAgent(spec) ? spec.id : undefined;
}

/**
 * The box's SSH target, or undefined when the registration carries no host.
 *
 * `identityFile` is set only when the provider actually mints a per-box key dir:
 * a provider that reports a `publicHost` but no keypair would otherwise get a
 * bogus absolute `"/id_ed25519"` written into the record. Omitting it leaves ssh
 * to its normal key resolution.
 */
export function buildSshTarget(
  provider: string,
  sandboxId: string,
  publicHost: string | undefined,
): SshTargetRecord | undefined {
  if (!publicHost) return undefined;
  const dir = boxSshDirForProvider(provider, sandboxId);
  return {
    host: publicHost,
    user: BOX_SSH_USER,
    ...(dir ? { identityFile: `${dir}/id_ed25519` } : {}),
  };
}

/** One registered worktree as this PC's record of it, under `projectRoot`. */
function worktreeRecordOf(
  w: BoxWorktree,
  projectRoot: string,
  reg: BoxRegistration,
): GitWorktreeRecord {
  const rel = w.containerPath === '/workspace' ? '' : w.containerPath.replace(/^\/workspace\//, '');
  // `projectRoot` is this PC's checkout of the PRIMARY repo. With a root repo
  // the others sit inside it; in a folder of clones (no `/workspace` entry) the
  // primary IS `projectRoot` and the other clones are its siblings.
  const primary = primaryWorktree(reg);
  const folderOfClones = primary !== null && primary.containerPath !== '/workspace';
  const hostMainRepo = !rel
    ? projectRoot
    : !folderOfClones
      ? join(projectRoot, rel)
      : w === primary
        ? projectRoot
        : join(dirname(projectRoot), rel);
  return {
    kind: rel ? 'nested' : 'root',
    branch: w.branch,
    sanctionedBranch: w.sanctionedBranch ?? w.branch,
    containerPath: w.containerPath,
    hostMainRepo,
    gitWorktreePath: '',
    relPathFromWorkspace: rel,
    ...(w.originUrl ? { originUrl: w.originUrl } : {}),
    ...(w.repoKey ? { repoKey: w.repoKey } : {}),
    ...(w.listed ? { listed: true } : {}),
  };
}

/**
 * Map a `BoxRegistration` (+ caller-supplied host context) to a `BoxRecord`.
 * Pure: it neither reads SSH keys nor writes state — the caller does that around
 * it. Idempotent-friendly: pass `existing` to preserve local identity on refresh.
 */
export function registrationToBoxRecord(
  reg: BoxRegistration,
  opts: RegistrationToRecordOptions,
): BoxRecord {
  const provider = reg.backend ?? 'docker';
  const sandboxId = reg.sandboxId ?? reg.boxId;
  const { existing, projectRoot, projectIndex, controlPlaneUrl, freshToken } = opts;

  const primary = primaryWorktree(reg);
  const branch = primary?.branch ?? `agentbox/${reg.name}`;
  const sanctionedBranch = primary?.sanctionedBranch ?? branch;
  const regAgents = registrationAgents(reg);

  // Git worktree bookkeeping points at the LOCAL clone (PC only). On the control
  // box `projectRoot` is undefined → no worktrees, which is correct: cloud
  // lifecycle/destroy need none, and host-side git RPCs would have no repo here.
  // Every registered repo comes back, each at its folder under the checkout; a
  // registration with no list is the one root repo it always was.
  const gitWorktrees: GitWorktreeRecord[] | undefined = projectRoot
    ? reg.worktrees && reg.worktrees.length > 0
      ? reg.worktrees.map((w) => worktreeRecordOf(w, projectRoot, reg))
      : [
          {
            kind: 'root',
            branch,
            sanctionedBranch,
            containerPath: '/workspace',
            hostMainRepo: projectRoot,
            gitWorktreePath: '',
            relPathFromWorkspace: '',
          },
        ]
    : undefined;

  return {
    id: existing?.id ?? reg.boxId,
    name: reg.name,
    displayName: existing?.displayName,
    provider,
    container: `cloud:${sandboxId}`,
    image: reg.image ?? existing?.image ?? '',
    workspacePath: projectRoot ?? existing?.workspacePath ?? '/workspace',
    projectRoot,
    projectIndex,
    // Tokens are regenerated only for a fresh adoption; a re-adopt keeps the
    // box's live tokens (already injected in the running box).
    relayToken: existing?.relayToken ?? reg.token ?? freshToken(),
    lastAgent: normalizeRegistrationAgent(reg.agent) ?? existing?.lastAgent,
    // The agent the box was created for, ANY agent (the line above normalises
    // a service agent such as openclaw away). Without it an adopted openclaw box looks
    // agentless to this PC, and `agents.list` hands it no gateway unit.
    // A record that already lists its agents keeps them (it may run several,
    // and `reg.agent` is only the first); otherwise the registration's.
    ...(existing?.agents && existing.agents.length > 0
      ? { agents: existing.agents }
      : regAgents
        ? { agents: [...regAgents] }
        : {}),
    // The box's named accounts travel with it, so an adopting PC never
    // reconciles it against its own DEFAULT login (llm-accounts Phase 3).
    ...((reg.accounts ?? existing?.accounts)
      ? { accounts: reg.accounts ?? existing?.accounts }
      : {}),
    // The hub egress proxy too, or an adopted box's agent would run direct.
    ...((reg.llmProxy ?? existing?.llmProxy)
      ? { llmProxy: reg.llmProxy ?? existing?.llmProxy }
      : {}),
    // And the create-time skip-permissions choice, or a relaunch from here
    // would follow this machine's config default.
    ...((reg.skipPermissions ?? existing?.skipPermissions)
      ? { skipPermissions: reg.skipPermissions ?? existing?.skipPermissions }
      : {}),
    ...((reg.remoteControl ?? existing?.remoteControl)
      ? { remoteControl: reg.remoteControl ?? existing?.remoteControl }
      : {}),
    // The repo identity, so this PC's own re-registrations keep it.
    ...((reg.originUrl ?? existing?.originUrl)
      ? { originUrl: reg.originUrl ?? existing?.originUrl }
      : {}),
    ...((reg.repoKey ?? existing?.repoKey) ? { repoKey: reg.repoKey ?? existing?.repoKey } : {}),
    // And the origin stamp: a rehydrate on this PC must send it, not stamp itself.
    ...((reg.originMachineId ?? existing?.originMachineId)
      ? {
          originMachineId: reg.originMachineId ?? existing?.originMachineId,
          ...((reg.originMachineLabel ?? existing?.originMachineLabel)
            ? { originMachineLabel: reg.originMachineLabel ?? existing?.originMachineLabel }
            : {}),
          ...((reg.originFolder ?? existing?.originFolder)
            ? { originFolder: reg.originFolder ?? existing?.originFolder }
            : {}),
        }
      : {}),
    // Fixed at create, like the relay's copy (`mergeRegistrationOrigin`): an
    // existing record keeps what it has (none included); only a record built
    // from the registration takes the registration's.
    ...((existing ? existing.projectId : reg.projectId)
      ? { projectId: existing ? existing.projectId : reg.projectId }
      : {}),
    // Fixed at create and never in a registration: the scope the creating hub
    // filed the box's checkpoints under, and the organization it was built for.
    // A refresh over the hub's own record (a PC sharing the hub's HOME, as under
    // `hub expose`) must keep them, or a capture falls back to the primary
    // repo's scope and a project box's checkpoint is never found again.
    ...(existing?.checkpointScope ? { checkpointScope: existing.checkpointScope } : {}),
    ...(existing?.tenant ? { tenant: existing.tenant } : {}),
    // The hub's registration says whose box it is (a reassign changes it there).
    ...ownerStampOf(reg.ownerUserId ? reg : existing),
    gitWorktrees,
    createdAt: reg.createdAt ?? existing?.createdAt ?? new Date().toISOString(),
    ssh: buildSshTarget(provider, sandboxId, reg.publicHost) ?? existing?.ssh,
    cloud: {
      ...existing?.cloud,
      backend: provider,
      sandboxId,
      image: reg.image ?? existing?.cloud?.image,
      webPort: reg.webPort ?? existing?.cloud?.webPort,
      publicHost: reg.publicHost ?? existing?.cloud?.publicHost,
      sandboxClass: reg.sandboxClass ?? existing?.cloud?.sandboxClass,
      bridgeToken: reg.bridgeToken ?? existing?.cloud?.bridgeToken ?? freshToken(),
      relayPreviewUrl: reg.previewUrl ?? existing?.cloud?.relayPreviewUrl,
      relayPreviewToken: reg.previewToken ?? existing?.cloud?.relayPreviewToken,
      workspaceBranch: branch,
      sanctionedBranch,
      lastState: existing?.cloud?.lastState ?? 'running',
      topology: 'control-plane',
      controlPlaneUrl,
      // A hub-created box clones in-box from a leased URL — it shares no fork
      // base with a PC, so the session-start live resync must skip it.
      hostSeeded: undefined,
    },
  };
}
