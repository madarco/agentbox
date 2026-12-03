// The cloud checkpoints of worker-built boxes, keyed by repo
// (docs/hub-checkpoints-plan.md), over this hub's providers.
import { CLOUD_PROVIDER_NAMES, listProjectsConfigured } from '@agentbox/config';
import type { Provider } from '@agentbox/core';
import { listCloudBackendDirs } from '@agentbox/sandbox-cloud';
import { readState } from '@agentbox/sandbox-core';
import { isRuntimeProviderName, loadProviderModuleByName } from '../../../lib/provider-importers';
import { createRepoCheckpoints } from './checkpoints';

/** Built-in cloud backends unioned with any on-disk checkpoint-store dir. */
export async function allCloudBackends(): Promise<string[]> {
  return [...new Set<string>([...CLOUD_PROVIDER_NAMES, ...(await listCloudBackendDirs())])];
}

/** A built-in cloud provider by backend name (plugin backends aren't bundled here). */
export async function cloudProviderForBackend(backend: string): Promise<Provider | null> {
  if (!isRuntimeProviderName(backend)) return null;
  return (await loadProviderModuleByName(backend)).provider;
}

export const repoCheckpoints = createRepoCheckpoints({
  listBoxes: async () => (await readState()).boxes,
  backends: allCloudBackends,
  checkpointRemover: async (backend) => {
    const cp = await cloudProviderForBackend(backend);
    return cp?.checkpoint ? (scope, ref) => cp.checkpoint!.remove(scope, ref) : null;
  },
  deleteSnapshot: async (backend, snapshotName) => {
    if (!isRuntimeProviderName(backend)) return;
    await (await loadProviderModuleByName(backend)).backend?.deleteSnapshot?.(snapshotName);
  },
  projectHashes: async () => (await listProjectsConfigured()).map((p) => p.hash),
  warn: (line) => console.warn(`[hub] ${line}`),
});
