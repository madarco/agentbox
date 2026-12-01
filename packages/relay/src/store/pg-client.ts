import type { Pool, PoolClient } from 'pg';

/**
 * Run `fn` on one checked-out pool client. The pool listens for a connection
 * error only while a client is idle; one dropped while checked out (a database
 * restart mid-migration) emits 'error' on the client, and with no listener that
 * is an unhandled error that takes the process down. The in-flight query
 * rejects on its own, so the listener only records the error, and a client
 * that saw one is released as broken rather than returned to the pool.
 */
export async function withPgClient<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let failed: Error | undefined;
  const onError = (err: Error): void => {
    failed = err;
  };
  client.on('error', onError);
  try {
    return await fn(client);
  } finally {
    client.off('error', onError);
    client.release(failed);
  }
}
