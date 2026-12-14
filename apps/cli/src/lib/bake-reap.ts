import type { BakeCleanupResult, BakeResource, Provider } from '@agentbox/core';
import {
  BAKE_LEDGER_DIR,
  readBakeLedger,
  removeBakeLedger,
  writeBakeLedger,
} from '@agentbox/sandbox-core';

export interface ReapBakeOutcome {
  provider: string | null;
  deleted: BakeResource[];
  failed: BakeCleanupResult['failed'];
  /** Resources the provider has no cleanup for (a plugin without `cleanupBakeResources`). */
  unsupported: BakeResource[];
}

/**
 * Delete what a bake's ledger still lists, through its provider's
 * `cleanupBakeResources`. The ledger is removed once everything is gone; what
 * failed to delete stays in it, so the next hub start tries again.
 */
export async function reapBakeLedger(args: {
  jobId: string;
  loadProvider: (name: string) => Promise<Pick<Provider, 'cleanupBakeResources'>>;
  log: (line: string) => void;
  dir?: string;
}): Promise<ReapBakeOutcome> {
  const dir = args.dir ?? BAKE_LEDGER_DIR;
  const ledger = readBakeLedger(args.jobId, dir);
  const outcome: ReapBakeOutcome = {
    provider: ledger?.provider ?? null,
    deleted: [],
    failed: [],
    unsupported: [],
  };
  if (!ledger || ledger.resources.length === 0) {
    removeBakeLedger(args.jobId, dir);
    return outcome;
  }
  const provider = await args.loadProvider(ledger.provider);
  if (typeof provider.cleanupBakeResources !== 'function') {
    outcome.unsupported = ledger.resources;
    args.log(
      `bake cleanup: provider ${ledger.provider} cannot delete bake resources; remove these by hand: ` +
        ledger.resources.map(describeResource).join(', '),
    );
    removeBakeLedger(args.jobId, dir);
    return outcome;
  }
  const result = await provider.cleanupBakeResources(ledger.resources, { onLog: args.log });
  outcome.deleted = result.deleted;
  outcome.failed = result.failed;
  if (result.failed.length === 0) {
    removeBakeLedger(args.jobId, dir);
  } else {
    writeBakeLedger({ ...ledger, resources: result.failed.map((f) => f.resource) }, dir);
  }
  return outcome;
}

export function describeResource(r: BakeResource): string {
  return r.region ? `${r.kind} ${r.id} (${r.region})` : `${r.kind} ${r.id}`;
}

/** One sentence for the job's `reason`. */
export function describeReapOutcome(o: ReapBakeOutcome): string {
  const parts: string[] = [];
  if (o.deleted.length > 0) parts.push(`deleted ${o.deleted.map(describeResource).join(', ')}`);
  if (o.failed.length > 0) {
    parts.push(
      `could not delete ${o.failed.map((f) => `${describeResource(f.resource)} (${f.error})`).join(', ')}; the next hub start retries`,
    );
  }
  if (o.unsupported.length > 0) {
    parts.push(`remove by hand: ${o.unsupported.map(describeResource).join(', ')}`);
  }
  return parts.length > 0 ? parts.join('; ') : 'nothing was left to delete';
}
