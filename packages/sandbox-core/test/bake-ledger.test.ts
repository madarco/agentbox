import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyBakeResourceEvent,
  listBakeLedgerJobIds,
  readBakeLedger,
  removeBakeLedger,
} from '../src/bake-ledger.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bake-ledger-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('bake ledger', () => {
  it('keeps what was created and not yet released', () => {
    const server = { kind: 'server', id: '42' };
    const firewall = { kind: 'firewall', id: '7' };
    applyBakeResourceEvent('job1', 'hetzner', { type: 'created', resource: firewall }, dir);
    applyBakeResourceEvent('job1', 'hetzner', { type: 'created', resource: server }, dir);
    applyBakeResourceEvent('job1', 'hetzner', { type: 'released', resource: server }, dir);
    expect(readBakeLedger('job1', dir)).toEqual({
      jobId: 'job1',
      provider: 'hetzner',
      resources: [firewall],
    });
    expect(listBakeLedgerJobIds(dir)).toEqual(['job1']);
  });

  it('records a resource once even when reported twice, and tells regions apart', () => {
    const a = { kind: 'snapshot', id: 's', region: 'us' };
    const b = { kind: 'snapshot', id: 's', region: 'eu' };
    applyBakeResourceEvent('j', 'daytona', { type: 'created', resource: a }, dir);
    applyBakeResourceEvent('j', 'daytona', { type: 'created', resource: a }, dir);
    applyBakeResourceEvent('j', 'daytona', { type: 'created', resource: b }, dir);
    applyBakeResourceEvent('j', 'daytona', { type: 'released', resource: a }, dir);
    expect(readBakeLedger('j', dir)?.resources).toEqual([b]);
  });

  it('reads a missing ledger as null and removes idempotently', () => {
    expect(readBakeLedger('none', dir)).toBeNull();
    removeBakeLedger('none', dir);
    expect(listBakeLedgerJobIds(join(dir, 'missing'))).toEqual([]);
  });
});
