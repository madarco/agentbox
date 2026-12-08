/**
 * Propagate pulled agent settings (skills/plugins/config items) from one box
 * to other boxes — the sync-layer core behind the `agentbox download <agent>`
 * propagate step. Everything here is additive: an item a target already has
 * is never overwritten, and plugin-registry merges are target-wins.
 *
 * Targets are abstracted behind `SettingsTarget`:
 *  - a live box over its provider's `SyncTransport` (`transportSettingsTarget`)
 *    — any cloud provider, or a running docker box;
 *  - a docker config *volume* via throwaway helper containers
 *    (`volumeSettingsTarget` in `@agentbox/sandbox-docker`) — covers every
 *    docker box sharing that volume, running or paused.
 *
 * Items are staged host-side first (`stageItemsViaTransport` /
 * sandbox-docker's `stageItemsFromVolume`) in the volume-style relative
 * layout, so propagation works even when the user declined the host
 * `~/.claude` write.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BoxRecord, SyncTransport } from '@agentbox/core';
import type { AgentId, HubOwned } from '@agentbox/core';
import {
  agentConfigVolume,
  DEFAULT_ACCOUNT_ID,
  isOtherHubDockerBox,
  namedAccounts,
} from '@agentbox/core';
import { resolveAgentSpec } from './registry.js';
import { mergeInstalledPlugins, mergeKnownMarketplaces } from './claude-pull.js';
import { agentBoxDir } from './agent-pull.js';

/** One staged settings item, in the volume-style relative layout. */
export interface StagedItem {
  /** Config-root-relative path (`skills/foo`, `plugins/cache/m/p`, `config.toml`). */
  rel: string;
  /** Human label for summaries (`skills/foo`, `config/skills`). */
  label: string;
  kind: 'dir' | 'file';
}

/**
 * Whether a staged set can carry per-account state and so must stay within the
 * source box's account: `agent`'s login file (or a directory above it), or any
 * FILE at the config root (codex's `config.toml` can pick the auth method). Sets
 * of nested content (skills, prompts, plugins) go to every box. An agent with
 * no named accounts is never bound. Pure apart from the registry lookup.
 */
export function stagedItemsAreAccountBound(agent: AgentId, items: readonly StagedItem[]): boolean {
  const spec = resolveAgentSpec(agent);
  if ((spec.accountKinds ?? []).length === 0) return false;
  const rel = spec.credential?.boxRelPath;
  return items.some(
    (i) =>
      (i.kind === 'file' && !i.rel.includes('/')) ||
      (rel !== undefined && (i.rel === rel || rel.startsWith(`${i.rel.replace(/\/+$/, '')}/`))),
  );
}

/** A pulled settings set staged host-side, ready to propagate to targets. */
export interface StagedSettings {
  agent: AgentId;
  /** Host dir holding the items at their `rel` paths. */
  stagingDir: string;
  items: StagedItem[];
  /** claude only: the source box's raw plugin registries for target merges. */
  sourceRegistries?: Record<string, unknown>;
}

/**
 * The box-side config root the staged rels apply under, per agent.
 *
 * Derived from the registry (`staticPaths[0].boxDir`). It used to be a switch
 * whose `default:` arm returned opencode's dir, so every agent but the named
 * two — including the demo agent and any plugin agent — was told its config
 * lived under `~/.local/share/opencode`.
 */
export function agentBoxConfigDir(agent: AgentId): string {
  return agentBoxDir(agent);
}

// The three `<agent>StagedItems` mappers lived here — a per-agent table in a
// layer that must not know about agents. Each knew only its own agent's pull
// shape, so each moved to `packages/agent-<id>/src/staged-items.ts`. The
// `StagedItem` contract and the transport that consumes it stay shared.

/** Stage box-side items into `stagingDir` (volume-style layout) over a transport. */
export async function stageItemsViaTransport(
  t: SyncTransport,
  boxDir: string,
  items: StagedItem[],
  stagingDir: string,
): Promise<void> {
  for (const item of items) {
    const dest = join(stagingDir, item.rel);
    if (item.kind === 'dir') {
      await mkdir(dest, { recursive: true });
      await t.pullTree(`${boxDir}/${item.rel}`, dest, { exclude: ['node_modules'] });
    } else {
      await mkdir(dirname(dest), { recursive: true });
      await t.pullFile(`${boxDir}/${item.rel}`, dest);
    }
  }
}

/** Create a scratch staging dir for a propagate run (caller rm's it). */
export async function makeStagingDir(agent: AgentId): Promise<string> {
  return mkdtemp(join(tmpdir(), `agentbox-${agent}-propagate-`));
}

export async function removeStagingDir(stagingDir: string): Promise<void> {
  await rm(stagingDir, { recursive: true, force: true });
}

/**
 * Minimal write seam for one propagate target — a live box over a transport or
 * a docker config volume via helper containers. All paths are config-root
 * relative (same layout as `StagedItem.rel`).
 */
export interface SettingsTarget {
  /** Human label for the per-target summary (box name or volume name). */
  label: string;
  exists(rel: string): Promise<boolean>;
  readText(rel: string): Promise<string | null>;
  /** `opts.mode` sets the file mode (e.g. 0o600 for credential blobs). */
  writeText(rel: string, content: string, opts?: { mode?: number }): Promise<void>;
  /** Copy a staged item into the target at `rel` (parents created, additive). */
  copyIn(stagingAbs: string, rel: string, kind: 'dir' | 'file'): Promise<void>;
}

/**
 * A `SettingsTarget` over a live box's `SyncTransport`, rooted at the agent's
 * box config dir. Ownership follows the transport's default exec user (the
 * box's `vscode`, whatever uid that is on the provider).
 */
export function transportSettingsTarget(
  t: SyncTransport,
  boxDir: string,
  label: string,
): SettingsTarget {
  const abs = (rel: string) => `${boxDir}/${rel}`;
  return {
    label,
    async exists(rel: string): Promise<boolean> {
      const r = await t.exec(['sh', '-c', `test -e '${abs(rel)}'`]);
      return r.exitCode === 0;
    },
    readText(rel: string): Promise<string | null> {
      return t.readText(abs(rel));
    },
    async writeText(rel: string, content: string, opts?: { mode?: number }): Promise<void> {
      const stage = await mkdtemp(join(tmpdir(), 'agentbox-target-write-'));
      try {
        const tmp = join(stage, 'file');
        await writeFile(tmp, content);
        await t.exec(['sh', '-c', `mkdir -p '${dirname(abs(rel))}'`]);
        await t.pushFile(tmp, abs(rel));
        if (opts?.mode !== undefined) {
          await t.exec(['sh', '-c', `chmod ${opts.mode.toString(8)} '${abs(rel)}'`]);
        }
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    },
    async copyIn(stagingAbs: string, rel: string, kind: 'dir' | 'file'): Promise<void> {
      if (kind === 'dir') {
        await t.exec(['sh', '-c', `mkdir -p '${abs(rel)}'`]);
        await t.pushTree(stagingAbs, abs(rel), { exclude: ['node_modules'] });
      } else {
        await t.exec(['sh', '-c', `mkdir -p '${dirname(abs(rel))}'`]);
        await t.pushFile(stagingAbs, abs(rel));
      }
    },
  };
}

export interface PropagateTargetResult {
  target: string;
  copied: string[];
  skipped: string[];
  mergedRegistries: string[];
  error?: string;
}

/** The two claude plugin registries a propagate merges into targets. */
const CLAUDE_REGISTRY_FILES: ReadonlyArray<{ key: string; rel: string }> = [
  { key: 'installed_plugins', rel: 'plugins/installed_plugins.json' },
  { key: 'known_marketplaces', rel: 'plugins/known_marketplaces.json' },
];

/**
 * Push one staged settings set into one target: copy items the target lacks,
 * then (claude) additively merge the source's plugin registries into the
 * target's — target-wins, and since source and target both use the container
 * plugin prefix, passing `/home/vscode` as the "host home" makes the merge
 * helpers' path rewrite the identity.
 */
export async function propagateStagedSettings(
  target: SettingsTarget,
  staged: StagedSettings,
): Promise<PropagateTargetResult> {
  const result: PropagateTargetResult = {
    target: target.label,
    copied: [],
    skipped: [],
    mergedRegistries: [],
  };
  for (const item of staged.items) {
    if (await target.exists(item.rel)) {
      result.skipped.push(item.label);
      continue;
    }
    await target.copyIn(join(staged.stagingDir, item.rel), item.rel, item.kind);
    result.copied.push(item.label);
  }

  if (staged.agent === 'claude' && staged.sourceRegistries) {
    for (const { key, rel } of CLAUDE_REGISTRY_FILES) {
      const source = staged.sourceRegistries[key];
      if (source === undefined) continue;
      const raw = await target.readText(rel);
      let targetJson: unknown;
      try {
        targetJson = raw === null ? undefined : JSON.parse(raw);
      } catch {
        targetJson = undefined;
      }
      const merged =
        key === 'installed_plugins'
          ? mergeInstalledPlugins(targetJson, source, { hostHome: '/home/vscode' })
          : mergeKnownMarketplaces(targetJson, source, { hostHome: '/home/vscode' });
      if (!merged.changed) continue;
      await target.writeText(rel, `${JSON.stringify(merged.data, null, 2)}\n`);
      result.mergedRegistries.push(rel);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// target planning
// ---------------------------------------------------------------------------

/** The BoxRecord fields target planning needs (structural, for pure tests). */
export interface PropagateBoxLike {
  id: string;
  name: string;
  provider?: string;
  projectRoot?: string;
  claudeConfigVolume?: string;
  codexConfigVolume?: string;
  opencodeConfigVolume?: string;
  /** Every agent's config volume, keyed by id. The three above are its mirror. */
  agentConfigVolumes?: Record<string, string>;
  /** Agents the box was created for. Absent = created before per-agent selection. */
  agents?: string[];
  /** Other agents' logins the box consumes as model auth (`borrowCredentials`). */
  borrowedCredentials?: string[];
  /** Named LLM account per agent (`BoxRecord.accounts`); absent = `default`. */
  accounts?: Record<string, string>;
  /** Docker agents with a per-box credential file (`BoxRecord.credentialFiles`). */
  credentialFiles?: string[];
  /** Who owns the box: a control box's docker box is not this machine's volume. */
  cloud?: HubOwned['cloud'];
}

export interface PropagatePlan<B extends PropagateBoxLike> {
  /**
   * Docker config volumes to write, each covering the named boxes (the shared
   * volume groups every non-isolated docker box — one write covers them all,
   * running or paused).
   */
  dockerVolumes: Array<{ volume: string; boxNames: string[]; shared: boolean }>;
  /** Cloud boxes to push to (caller checks each is running / resumable). */
  cloudBoxes: B[];
  /**
   * Boxes that BORROW this agent's login as model auth (any provider). They
   * mount no config volume for it, so the push goes over the box's transport
   * to the agent's canonical path, and the consuming agent's ingest task is
   * re-run afterwards. A box that both runs and borrows the agent is listed
   * once, under the running set.
   */
  borrowingBoxes: B[];
  /**
   * Docker boxes whose credential file is their own (`credentialFiles`), on a
   * `credential` run only: each gets its file written, never its volume, which
   * may be another account's after a switch.
   */
  dockerBoxFiles: B[];
  /**
   * Docker boxes another hub owns (a control box built them): their volumes and
   * container are on that hub's engine, which this machine cannot write. Never
   * planned as a volume here; the caller says they were skipped and why.
   */
  otherHubBoxes: B[];
}

/**
 * The box's docker config volume for `agent`, or undefined when it has none.
 *
 * `agentConfigVolume` reads the keyed map and falls back to the three legacy
 * named fields. This was a switch with a `default:` arm returning opencode's
 * volume, which would have fanned a fourth agent's credentials into opencode's
 * store.
 */
function isolatedVolumeOf(box: PropagateBoxLike, agent: AgentId): string | undefined {
  return agentConfigVolume(box as BoxRecord, agent);
}

/**
 * Plan which stores a propagate run must write: dedup docker boxes onto their
 * config volumes (shared volume once) and list cloud boxes individually.
 * `scope: 'project'` keeps only boxes whose `projectRoot` matches the source's.
 * `excludeVolume` drops the source box's own volume (propagating a docker
 * box's items back into the volume they came from is a guaranteed no-op).
 */
export function planPropagateTargets<B extends PropagateBoxLike>(
  boxes: B[],
  opts: {
    agent: AgentId;
    sourceBoxId: string;
    scope: 'project' | 'all';
    projectRoot?: string;
    excludeVolume?: string;
    /**
     * The LLM account whose login is being fanned out (llm-accounts Phase 4).
     * When set, only boxes on that account for `agent` are targets — `default`
     * means boxes whose record names no account. The credential fan-out always
     * passes one; settings propagation passes one unless the set is known to
     * carry no per-account state ({@link stagedItemsAreAccountBound}). Absent =
     * every box.
     */
    account?: string;
    /** A credential fan-out: docker boxes with their own file go to `dockerBoxFiles`. */
    credential?: boolean;
  },
): PropagatePlan<B> {
  const sharedVolume = resolveAgentSpec(opts.agent).dockerVolume;
  const inScope = boxes.filter(
    (b) =>
      b.id !== opts.sourceBoxId &&
      (opts.scope === 'all' || (b.projectRoot ?? '') === (opts.projectRoot ?? '')),
  );
  const volumes = new Map<string, { boxNames: string[]; shared: boolean }>();
  const cloudBoxes: B[] = [];
  const borrowingBoxes: B[] = [];
  const dockerBoxFiles: B[] = [];
  const otherHubBoxes: B[] = [];
  for (const box of inScope) {
    // A credential fan-out carries ONE account's login: a box on another
    // account for this agent (running it, or borrowing it as model auth) must
    // never receive it, or its login would be replaced by someone else's.
    if (
      opts.account !== undefined &&
      (namedAccounts(box.accounts)?.[opts.agent] ?? DEFAULT_ACCOUNT_ID) !== opts.account
    ) {
      continue;
    }
    // A box created for a specific agent set must not be handed another agent's
    // credential. This is the fan-out's own gate: it pushes STRAIGHT INTO a
    // cloud box, so without it a resume re-seeds every agent's token and
    // silently undoes the create-time isolation. Docker is unaffected — its
    // push targets a volume the box doesn't mount.
    if (box.agents && !box.agents.includes(opts.agent)) {
      // Unless the box consumes that login as model auth, in which case the
      // fresh blob goes to the canonical path its ingest task reads.
      if (box.borrowedCredentials?.includes(opts.agent)) {
        (isOtherHubDockerBox(box) ? otherHubBoxes : borrowingBoxes).push(box);
      }
      continue;
    }
    if (isOtherHubDockerBox(box)) {
      otherHubBoxes.push(box);
      continue;
    }
    if ((box.provider ?? 'docker') !== 'docker') {
      cloudBoxes.push(box);
      continue;
    }
    if (opts.credential && box.credentialFiles?.includes(opts.agent)) {
      dockerBoxFiles.push(box);
      continue;
    }
    const recorded = isolatedVolumeOf(box, opts.agent);
    // A box on a NAMED account mounts its account's volume, always recorded at
    // create. Without that record there is no safe target: the shared volume is
    // the DEFAULT login's, so falling back to it would hand it this account.
    if (recorded === undefined && namedAccounts(box.accounts)?.[opts.agent] !== undefined) {
      continue;
    }
    const volume = recorded ?? sharedVolume;
    if (volume === opts.excludeVolume) continue;
    const entry = volumes.get(volume) ?? { boxNames: [], shared: volume === sharedVolume };
    entry.boxNames.push(box.name);
    volumes.set(volume, entry);
  }
  return {
    dockerVolumes: [...volumes.entries()].map(([volume, v]) => ({ volume, ...v })),
    cloudBoxes,
    borrowingBoxes,
    dockerBoxFiles,
    otherHubBoxes,
  };
}
