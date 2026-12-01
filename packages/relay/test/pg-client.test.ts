import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { withPgClient } from '../src/store/pg-client.js';

/** A pool whose one client is an EventEmitter that records how it was released. */
function fakePool(): { pool: Pool; client: EventEmitter & { released?: unknown[] } } {
  const client = Object.assign(new EventEmitter(), {
    released: undefined as unknown[] | undefined,
    release(...args: unknown[]) {
      client.released = args;
    },
  });
  const pool = { connect: () => Promise.resolve(client) } as unknown as Pool;
  return { pool, client };
}

describe('withPgClient', () => {
  it('absorbs a connection error raised while the client is checked out', async () => {
    const { pool, client } = fakePool();
    const dropped = new Error('terminating connection due to administrator command');
    await expect(
      withPgClient(pool, () => {
        // Without a listener, EventEmitter throws on 'error'.
        client.emit('error', dropped);
        return Promise.reject(new Error('query failed: connection lost'));
      }),
    ).rejects.toThrow(/connection lost/);
    // Released as broken, so the pool discards it instead of reusing it.
    expect(client.released).toEqual([dropped]);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('returns a healthy client to the pool and removes its listener', async () => {
    const { pool, client } = fakePool();
    expect(await withPgClient(pool, () => Promise.resolve(42))).toBe(42);
    expect(client.released).toEqual([undefined]);
    expect(client.listenerCount('error')).toBe(0);
  });
});
