import type { BenchShareErrorCode } from '@/lib/backend/bench-share';
import { fail } from '../../lib/envelope';

export function benchShare() {
  return globalThis.__AGENTBOX_HUB_BENCH_SHARE;
}

export const unavailable = (): Response =>
  fail('backend_unavailable', 'the benchmark sender is not running on this hub');

const CODES = new Set<string>([
  'invalid_request',
  'conflict',
  'rate_limited',
  'backend_unavailable',
  'upstream_error',
] satisfies BenchShareErrorCode[]);

export function failBench(e: unknown): Response {
  // Matched by name, not `instanceof`: the service is built by the custom server,
  // and this route's bundle holds its own copy of the error class.
  const err = e as { name?: unknown; code?: unknown; message?: unknown; retryAfter?: unknown };
  if (err?.name === 'BenchShareError' && typeof err.code === 'string' && CODES.has(err.code)) {
    const code = err.code as BenchShareErrorCode;
    const message = String(err.message);
    if (typeof err.retryAfter !== 'number') return fail(code, message);
    const res = fail(code, message, { retryAfter: err.retryAfter });
    res.headers.set('Retry-After', String(err.retryAfter));
    return res;
  }
  return fail('internal', `benchmark share failed: ${e instanceof Error ? e.message : String(e)}`);
}
