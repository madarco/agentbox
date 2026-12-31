// The provider list with freshness, and the queue's bake jobs.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { enqueuePrepareJob, loadQueue } from '@agentbox/relay';
import type { CreateBoxResult, HubBackend } from '../../../lib/boxes/backend-types';
import type { ProviderOption } from '../../../lib/boxes/types';
import { isRuntimeProviderName } from '../../../lib/provider-importers';
import { listProvidersWithFreshness } from './provider-freshness';
import {
  binOnPath,
  expandRemoteDockerHosts,
  hasProviderCredentials,
  listProviders,
  readSecretsKeys,
  withRemoteProviders,
} from './provider-list';

const execFileAsync = promisify(execFile);

/**
 * Canonical form of an agent set for dedupe comparison: sorted, deduped,
 * comma-joined. Absent and empty both collapse to `''` (the agentless base) so
 * a request that omits the field matches one that sends `[]`.
 */
function normalizeAgents(agents: readonly string[] | undefined): string {
  return [...new Set((agents ?? []).map((a) => a.trim()).filter((a) => a.length > 0))]
    .sort()
    .join(',');
}

// Per-provider serialization of prepare-enqueue: `prepareProvider` reads the
// queue then enqueues, which isn't atomic across two concurrent POSTs (both could
// miss an existing job and queue duplicates). Chaining per provider makes the
// check+enqueue effectively atomic within this single-process backend — the
// second call waits, then finds the first's job and returns the same jobId.
const prepareEnqueueChain = new Map<string, Promise<unknown>>();

/** Cheap `docker info` reachability probe (short timeout) for the bake precheck. */
async function dockerDaemonReachable(): Promise<boolean> {
  try {
    await execFileAsync('docker', ['info'], { timeout: 8000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Host-side prechecks before enqueuing a bake, so an unmet prerequisite fails
 * fast with a clear message instead of a confusing mid-bake error. Returns an
 * error string when unmet, else null.
 */
async function preparePrecheck(id: string): Promise<string | null> {
  if (id === 'docker') {
    return (await dockerDaemonReachable())
      ? null
      : 'Docker daemon is not reachable on this host — start Docker and try again.';
  }
  // Cloud providers need credentials first.
  if (!hasProviderCredentials(id, readSecretsKeys())) {
    return `No credentials for ${id} — add them before baking.`;
  }
  if (id === 'hetzner') {
    const [ssh, scp] = await Promise.all([binOnPath('ssh'), binOnPath('scp')]);
    if (!ssh || !scp) {
      return 'Hetzner baking needs the OpenSSH client (`ssh`/`scp`) on the host — install it and retry.';
    }
  }
  return null;
}

export function createProvidersBackend(deps: {
  pokeQueue(): void;
}): Pick<HubBackend, 'providers' | 'providersWithFreshness' | 'prepareProvider'> {
  return {
    async providers(): Promise<ProviderOption[]> {
      return withRemoteProviders(listProviders(await loadQueue().catch(() => [])));
    },

    async providersWithFreshness(opts): Promise<ProviderOption[]> {
      const fresh = await listProvidersWithFreshness(
        await withRemoteProviders(listProviders(await loadQueue())),
      );
      return opts?.expandRemoteDockerHosts ? expandRemoteDockerHosts(fresh) : fresh;
    },

    prepareProvider(id, opts): Promise<CreateBoxResult> {
      if (!isRuntimeProviderName(id))
        return Promise.resolve({ ok: false, error: `unknown provider ${id}` });
      // Serialize per provider so concurrent POSTs can't both miss the in-flight
      // job and enqueue duplicates (the check+enqueue below isn't atomic on its own).
      const prev = prepareEnqueueChain.get(id) ?? Promise.resolve();
      const run = prev.then(async (): Promise<CreateBoxResult> => {
        try {
          // One bake per provider AND agent set at a time. Keying on the
          // provider alone would hand a `--agents codex` request the jobId of an
          // in-flight `--agents claude` bake, and the caller would wait on, and
          // report success for, an artifact that never contains codex.
          const wantAgents = normalizeAgents(opts?.agents);
          const existing = (await loadQueue()).find(
            (j) =>
              j.kind === 'prepare' &&
              j.providerName === id &&
              normalizeAgents(j.prepare?.agents) === wantAgents &&
              (j.status === 'queued' || j.status === 'running'),
          );
          if (existing) return { ok: true, jobId: existing.id };
          const precheck = await preparePrecheck(id);
          if (precheck) return { ok: false, error: precheck };
          const { job } = await enqueuePrepareJob({
            providerName: id,
            force: opts?.force,
            ...(opts?.agentSettings ? { agentSettings: opts.agentSettings } : {}),
            ...(opts?.agents ? { agents: opts.agents } : {}),
            build: opts?.build,
            size: opts?.size,
            location: opts?.location,
            name: opts?.name,
          });
          deps.pokeQueue();
          return { ok: true, jobId: job.id };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      });
      // Keep the chain alive for the next call without letting a rejection break it.
      prepareEnqueueChain.set(
        id,
        run.catch(() => {}),
      );
      return run;
    },
  };
}
