// `agentbox prune`: the docker sweep, and a cloud provider's untracked sandboxes.
import { pruneOrphanProjectConfigs } from '@agentbox/config';
import {
  ALL_ORGANIZATIONS,
  DEFAULT_TENANT_SCOPE,
  type CloudSandboxSummary,
  type TenantFilter,
} from '@agentbox/core';
import type { RelayServerHandle } from '@agentbox/relay';
import { readState } from '@agentbox/sandbox-core';
import { listBoxes, pruneBoxes } from '@agentbox/sandbox-docker';
import { errMsg, reapStoreState } from '../../(boxes)/lib/box-access';
import type { CloudOrphanView, HubBackend, PruneView } from '../../../lib/boxes/backend-types';
import { isRuntimeProviderName, loadProviderModuleByName } from '../../../lib/provider-importers';

/** Live project roots whose per-project config must survive `prune --all`. */
async function liveProjectRootsForPrune(): Promise<string[]> {
  try {
    return (await listBoxes())
      .map((b) => b.projectRoot)
      .filter((p): p is string => typeof p === 'string');
  } catch {
    return [];
  }
}

/** General (docker + orphan-config) prune. Dry-run changes nothing. */
async function pruneGeneral(all: boolean, dryRun: boolean): Promise<PruneView> {
  const protectedPaths = all ? await liveProjectRootsForPrune() : [];
  const result = await pruneBoxes({ all, dryRun });
  const projectConfigs = all
    ? (await pruneOrphanProjectConfigs({ dryRun, protectedPaths })).removed.map(
        (r) => r.originalPath,
      )
    : [];
  return { kind: 'general', result, projectConfigs };
}

/**
 * Enumerate a cloud provider's untracked sandboxes (created by us — a friendly
 * name — but not in this fleet's state). Returns the backend so the caller can
 * delete + reap. The filter keeps only sandboxes whose name carries our
 * friendly-name marker, so a co-tenant's sandboxes are never touched.
 */
async function enumerateCloudOrphans(
  provider: string,
  notOurs: ReadonlySet<string>,
): Promise<
  | {
      ok: true;
      backend: Pick<import('@agentbox/core').CloudBackend, 'destroy'>;
      orphans: CloudSandboxSummary[];
    }
  | { ok: false; error: string }
> {
  if (!isRuntimeProviderName(provider)) return { ok: false, error: `unknown provider ${provider}` };
  const [listed, state] = await Promise.all([listProviderSandboxes(provider), readState()]);
  if (!listed) {
    return { ok: false, error: `${provider} backend can't enumerate sandboxes for prune` };
  }
  const knownIds = new Set<string>();
  for (const b of state.boxes) {
    if ((b.provider ?? 'docker') === provider && b.cloud?.sandboxId)
      knownIds.add(b.cloud.sandboxId);
  }
  const orphans = listed.list.filter(
    (sb) => !knownIds.has(sb.sandboxId) && !notOurs.has(sb.sandboxId) && (sb.name ?? '').length > 0,
  );
  return { ok: true, backend: listed.backend, orphans };
}

/**
 * Every sandbox the provider's backend lists, tracked or not, with a destroy:
 * prune filters it to orphans, the lab benchmark sweep matches it by box name
 * (docs/bench-lab-plan.md). Null when the provider cannot enumerate.
 */
export async function listProviderSandboxes(provider: string): Promise<{
  list: CloudSandboxSummary[];
  destroy(sandboxId: string): Promise<void>;
  backend: Pick<import('@agentbox/core').CloudBackend, 'destroy'>;
} | null> {
  if (!isRuntimeProviderName(provider)) return null;
  const mod = await loadProviderModuleByName(provider);
  if (mod.ensureCredentials) await mod.ensureCredentials();
  const backend = mod.backend;
  if (!backend?.list) return null;
  return {
    list: await backend.list(),
    destroy: (sandboxId) => backend.destroy({ sandboxId }),
    backend,
  };
}

/** Sandboxes registered by another organization: never this caller's orphans. */
async function sandboxesOfOthers(
  store: RelayServerHandle['store'],
  filter: TenantFilter,
): Promise<Set<string>> {
  const [own, all] = await Promise.all([
    store.listBoxes(filter),
    store.listBoxes(ALL_ORGANIZATIONS),
  ]);
  const ours = new Set(own.map((r) => r.boxId));
  return new Set(all.flatMap((r) => (!ours.has(r.boxId) && r.sandboxId ? [r.sandboxId] : [])));
}

function orphanView(sb: CloudSandboxSummary): CloudOrphanView {
  return { sandboxId: sb.sandboxId, name: sb.name, state: sb.state, createdAt: sb.createdAt };
}

export function createPruneBackend(deps: {
  handle: RelayServerHandle;
  /** A pruned record is a box that is gone: nothing else will say so. */
  boxGone(boxId: string): Promise<unknown>;
}): Pick<HubBackend, 'pruneFleet'> {
  const { handle } = deps;
  return {
    async pruneFleet(opts, filter = DEFAULT_TENANT_SCOPE): Promise<PruneView> {
      try {
        const dryRun = opts.dryRun === true;
        const provider = opts.provider;
        if (!provider || provider === 'docker') {
          const view = await pruneGeneral(opts.all === true, dryRun);
          // Reap the Store registration of every docker record we just removed, so
          // a pruned orphan (its container vanished — crash, manual `docker rm`,
          // OOM) doesn't linger in the hub-store-backed `agentbox ls` as a ghost.
          // A normal `destroy` already reaps the Store; prune must too now that the
          // listing comes from the Store, not state.json. Idempotent + best-effort.
          if (!dryRun && view.kind === 'general') {
            for (const id of view.result.removedRecords) {
              await reapStoreState(handle, id).catch(() => false);
              // A pruned record is a box that is gone: nothing else will say so,
              // and reconciliation no longer infers it from the inventory.
              await deps.boxGone(id).catch(() => {});
            }
          }
          return view;
        }
        const enumRes = await enumerateCloudOrphans(
          provider,
          await sandboxesOfOthers(handle.store, filter),
        );
        if (!enumRes.ok) return { kind: 'error', error: enumRes.error };
        const orphanViews = enumRes.orphans.map(orphanView);
        if (dryRun || enumRes.orphans.length === 0) {
          return {
            kind: 'cloud',
            provider,
            dryRun: true,
            orphans: orphanViews,
            deleted: 0,
            failed: 0,
            reaped: 0,
          };
        }
        let deleted = 0;
        let failed = 0;
        const deletedIds: string[] = [];
        for (const sb of enumRes.orphans) {
          try {
            await enumRes.backend.destroy({ sandboxId: sb.sandboxId });
            deleted++;
            deletedIds.push(sb.sandboxId);
          } catch {
            failed++;
          }
        }
        // Reap the control-box Store registrations of the just-deleted sandboxes
        // (server-side, replacing the CLI's old reapSandboxesOnControlBox): map
        // sandbox id -> box id through the store, then reap that box's state.
        let reaped = 0;
        if (deletedIds.length > 0) {
          const wanted = new Set(deletedIds);
          const regs = await handle.store.listBoxes(ALL_ORGANIZATIONS).catch(() => []);
          for (const reg of regs) {
            if (reg.sandboxId && wanted.has(reg.sandboxId)) {
              if (await reapStoreState(handle, reg.boxId)) reaped++;
              await deps.boxGone(reg.boxId).catch(() => {});
            }
          }
        }
        return {
          kind: 'cloud',
          provider,
          dryRun: false,
          orphans: orphanViews,
          deleted,
          failed,
          reaped,
        };
      } catch (err) {
        return { kind: 'error', error: errMsg(err) };
      }
    },
  };
}
