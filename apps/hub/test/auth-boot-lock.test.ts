import { describe, expect, it } from 'vitest';
import {
  AuthBootLockTimeoutError,
  type BootLockClient,
  withAuthBootLock,
} from '../lib/db/auth-ddl';
import type { AuthDb } from '../lib/db/index';

// The Postgres bootstrap lock must be transaction-scoped on a connection of its
// own: a session-level lock outlives its unlock behind a transaction-mode pooler
// (pgbouncer), and the next boot hangs. A waiter must not sit in an open
// transaction either, since that pins one of the pooler's server connections.
// These pin the statements it sends and that every path ends the transaction and
// closes the connection.

const PG = { dialect: 'pg', connectionString: 'postgres://unused' } as unknown as AuthDb;

/** Answers the try-lock with `free` in turn (the last value repeats). */
function fakeClient(opts: { free?: boolean[]; failOn?: RegExp; error?: unknown } = {}) {
  const log: string[] = [];
  const free = [...(opts.free ?? [true])];
  const client: BootLockClient = {
    connect: async () => {
      log.push('connect');
    },
    query: async (sql: string) => {
      log.push(sql);
      if (opts.failOn?.test(sql)) throw opts.error;
      if (/pg_try_advisory_xact_lock/.test(sql)) {
        const locked = free.length > 1 ? free.shift()! : free[0]!;
        return { rows: [{ locked }] };
      }
      return { rows: [] };
    },
    end: async () => {
      log.push('end');
    },
  };
  return { client, log };
}

const TRY = 'SELECT pg_try_advisory_xact_lock($1) AS locked';

describe('withAuthBootLock (Postgres)', () => {
  it('locks for one transaction on its own connection, then commits', async () => {
    const { client, log } = fakeClient();
    const out = await withAuthBootLock(PG, async () => 'ran', { client: () => client });
    expect(out).toBe('ran');
    expect(log).toEqual(['connect', 'BEGIN', TRY, 'COMMIT', 'end']);
    expect(log.join(' ')).not.toMatch(/pg_advisory_lock\(|pg_advisory_unlock/);
  });

  it('waits outside a transaction while another hub holds the lock', async () => {
    const { client, log } = fakeClient({ free: [false, false, true] });
    let ranInside = false;
    await withAuthBootLock(
      PG,
      async () => {
        ranInside = log.at(-1) === TRY;
      },
      { client: () => client, retryMs: 1 },
    );
    expect(ranInside).toBe(true);
    expect(log).toEqual([
      'connect',
      'BEGIN',
      TRY,
      'ROLLBACK',
      'BEGIN',
      TRY,
      'ROLLBACK',
      'BEGIN',
      TRY,
      'COMMIT',
      'end',
    ]);
  });

  it('rolls back and closes when the bootstrap fails, keeping its error', async () => {
    const { client, log } = fakeClient();
    await expect(
      withAuthBootLock(
        PG,
        async () => {
          throw new Error('migration broke');
        },
        { client: () => client },
      ),
    ).rejects.toThrow('migration broke');
    expect(log.slice(-2)).toEqual(['ROLLBACK', 'end']);
    expect(log).not.toContain('COMMIT');
  });

  it('says so clearly when another hub holds the lock past the timeout', async () => {
    const { client, log } = fakeClient({ free: [false] });
    let ran = false;
    await expect(
      withAuthBootLock(
        PG,
        async () => {
          ran = true;
        },
        { client: () => client, timeoutMs: 20, retryMs: 2 },
      ),
    ).rejects.toBeInstanceOf(AuthBootLockTimeoutError);
    expect(ran).toBe(false);
    expect(log.at(-1)).toBe('end');
    expect(log.at(-2)).toBe('ROLLBACK');
  });

  it('keeps the bootstrap error when the rollback itself fails', async () => {
    const { client } = fakeClient({ failOn: /ROLLBACK/, error: new Error('connection lost') });
    await expect(
      withAuthBootLock(
        PG,
        async () => {
          throw new Error('seed broke');
        },
        { client: () => client },
      ),
    ).rejects.toThrow('seed broke');
  });

  it('takes no lock on SQLite', async () => {
    let made = false;
    const out = await withAuthBootLock({ dialect: 'sqlite' } as unknown as AuthDb, async () => 1, {
      client: () => {
        made = true;
        return fakeClient().client;
      },
    });
    expect(out).toBe(1);
    expect(made).toBe(false);
  });
});
