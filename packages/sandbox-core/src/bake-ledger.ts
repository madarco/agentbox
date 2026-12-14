/**
 * The bake resource ledger: what a hub-run `prepare` job has created on a cloud
 * and not yet released, kept on disk so the NEXT process can delete it.
 *
 * A provider's `prepare` cleans up its temp server/firewall/sandbox in its own
 * failure path, but a bake killed mid-flight (the hub restarted, `hub update`
 * replaced the container) never reaches that code, and the resources stayed on
 * the bill. The worker feeds `PrepareOptions.onResource` into this ledger; the
 * relay's queue loop reaps the ledger of any bake whose worker is gone by
 * handing it to the provider's `cleanupBakeResources`.
 *
 * Writes are synchronous on purpose: the whole point is to be on disk before
 * the process can be killed, and `onResource` is a fire-and-forget callback.
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BakeResource, BakeResourceEvent } from '@agentbox/core';
import { STATE_DIR } from './state.js';

export const BAKE_LEDGER_DIR = join(STATE_DIR, 'bake-resources');

export interface BakeLedger {
  jobId: string;
  provider: string;
  resources: BakeResource[];
}

export function bakeLedgerPath(jobId: string, dir = BAKE_LEDGER_DIR): string {
  return join(dir, `${jobId}.json`);
}

function sameResource(a: BakeResource, b: BakeResource): boolean {
  return a.kind === b.kind && a.id === b.id && (a.region ?? '') === (b.region ?? '');
}

export function readBakeLedger(jobId: string, dir = BAKE_LEDGER_DIR): BakeLedger | null {
  try {
    const parsed = JSON.parse(readFileSync(bakeLedgerPath(jobId, dir), 'utf8')) as BakeLedger;
    if (!parsed || !Array.isArray(parsed.resources)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeBakeLedger(ledger: BakeLedger, dir = BAKE_LEDGER_DIR): void {
  mkdirSync(dir, { recursive: true });
  const final = bakeLedgerPath(ledger.jobId, dir);
  const tmp = `${final}.tmp.${String(process.pid)}`;
  writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, final);
}

/** Apply one `onResource` event to the job's ledger. */
export function applyBakeResourceEvent(
  jobId: string,
  provider: string,
  event: BakeResourceEvent,
  dir = BAKE_LEDGER_DIR,
): void {
  const ledger = readBakeLedger(jobId, dir) ?? { jobId, provider, resources: [] };
  const rest = ledger.resources.filter((r) => !sameResource(r, event.resource));
  ledger.resources = event.type === 'created' ? [...rest, event.resource] : rest;
  writeBakeLedger(ledger, dir);
}

export function removeBakeLedger(jobId: string, dir = BAKE_LEDGER_DIR): void {
  rmSync(bakeLedgerPath(jobId, dir), { force: true });
}

/** Job ids that have a ledger on disk. */
export function listBakeLedgerJobIds(dir = BAKE_LEDGER_DIR): string[] {
  try {
    return readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .map((n) => n.slice(0, -'.json'.length));
  } catch {
    return [];
  }
}
