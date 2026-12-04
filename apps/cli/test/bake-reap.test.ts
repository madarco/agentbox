import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BakeResource, Provider } from '@agentbox/core';
import { applyBakeResourceEvent, readBakeLedger } from '@agentbox/sandbox-core';
import { describeReapOutcome, reapBakeLedger } from '../src/lib/bake-reap.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bake-reap-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const server: BakeResource = { kind: 'server', id: '42' };
const firewall: BakeResource = { kind: 'firewall', id: '7' };

function seed(provider = 'hetzner'): void {
  for (const resource of [firewall, server]) {
    applyBakeResourceEvent('job', provider, { type: 'created', resource }, dir);
  }
}

/** A fake cloud backend: deletes everything except the ids in `stuck`. */
function fakeProvider(stuck: string[] = []): {
  provider: Pick<Provider, 'cleanupBakeResources'>;
  seen: BakeResource[][];
} {
  const seen: BakeResource[][] = [];
  return {
    seen,
    provider: {
      cleanupBakeResources: async (resources) => {
        seen.push(resources);
        return {
          deleted: resources.filter((r) => !stuck.includes(r.id)),
          failed: resources
            .filter((r) => stuck.includes(r.id))
            .map((resource) => ({ resource, error: 'locked' })),
        };
      },
    },
  };
}

describe('reapBakeLedger (cleanup after a bake the hub restart killed)', () => {
  it('hands the ledger to its provider and removes it once everything is gone', async () => {
    seed();
    const fake = fakeProvider();
    const loaded: string[] = [];
    const outcome = await reapBakeLedger({
      jobId: 'job',
      loadProvider: async (name) => {
        loaded.push(name);
        return fake.provider;
      },
      log: () => {},
      dir,
    });
    expect(loaded).toEqual(['hetzner']);
    expect(fake.seen).toEqual([[firewall, server]]);
    expect(outcome.deleted).toEqual([firewall, server]);
    expect(readBakeLedger('job', dir)).toBeNull();
    expect(describeReapOutcome(outcome)).toBe('deleted firewall 7, server 42');
  });

  it('keeps what failed to delete so the next hub start retries it', async () => {
    seed();
    const outcome = await reapBakeLedger({
      jobId: 'job',
      loadProvider: async () => fakeProvider(['42']).provider,
      log: () => {},
      dir,
    });
    expect(readBakeLedger('job', dir)?.resources).toEqual([server]);
    expect(describeReapOutcome(outcome)).toContain('could not delete server 42 (locked)');
  });

  it('does not load a provider for an empty or missing ledger', async () => {
    const outcome = await reapBakeLedger({
      jobId: 'job',
      loadProvider: async () => {
        throw new Error('should not load');
      },
      log: () => {},
      dir,
    });
    expect(describeReapOutcome(outcome)).toBe('nothing was left to delete');
  });

  it('names what to remove by hand when the provider has no cleanup', async () => {
    seed('some-plugin');
    const lines: string[] = [];
    const outcome = await reapBakeLedger({
      jobId: 'job',
      loadProvider: async () => ({}),
      log: (l) => lines.push(l),
      dir,
    });
    expect(outcome.unsupported).toEqual([firewall, server]);
    expect(lines.join('\n')).toContain('remove these by hand: firewall 7, server 42');
    expect(readBakeLedger('job', dir)).toBeNull();
  });
});
