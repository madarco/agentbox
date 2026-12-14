import type { LabRun, RollupRow } from './store';

/**
 * First UTC day a provider's numbers count, for a provider whose platform
 * changed under the same name. Daytona moved to v2 (every sandbox a Firecracker
 * VM) on 2026-12-14; the v0 container rows before it measure another system.
 * Filtered on read, not deleted: hubs resend their last 8 days on every
 * submission, so a deleted row would come back.
 */
export const BENCH_PROVIDER_EPOCHS: Readonly<Record<string, string>> = {
  daytona: '2026-12-15',
};

function providerOf(row: unknown): string | undefined {
  const p = (row as { provider?: unknown } | null)?.provider;
  return typeof p === 'string' ? p : undefined;
}

function beforeEpoch(provider: string | undefined, day: string): boolean {
  const epoch = provider ? BENCH_PROVIDER_EPOCHS[provider] : undefined;
  return epoch !== undefined && day < epoch;
}

export function dropPreEpochRollup(rows: RollupRow[]): RollupRow[] {
  return rows.filter((r) => !beforeEpoch(providerOf(r.data), r.day));
}

export function dropPreEpochLab(runs: LabRun[]): LabRun[] {
  return runs.map((run) => {
    const data = run.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') return run;
    const kept: Record<string, unknown> = {};
    for (const [section, rows] of Object.entries(data)) {
      kept[section] = Array.isArray(rows)
        ? rows.filter((row) => !beforeEpoch(providerOf(row), run.day))
        : rows;
    }
    return { ...run, data: kept };
  });
}
