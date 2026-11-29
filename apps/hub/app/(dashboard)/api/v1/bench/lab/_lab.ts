import type { LabService } from '@/lib/backend/bench-lab';
import { fail } from '../../lib/envelope';

/**
 * The lab service, or the response to send instead: 404 while the owner-only
 * switch (`AGENTBOX_BENCH_LAB`) is off, so the routes do not exist for anyone
 * else; 503 when the store did not open.
 */
export function lab(): { ok: true; s: LabService } | { ok: false; res: Response } {
  // The switch first: on a hub without it the routes do not exist, whatever
  // state the lab store is in.
  if (globalThis.__AGENTBOX_HUB_BENCH_LAB_ENABLED?.() !== true) {
    return { ok: false, res: fail('not_found', 'not found') };
  }
  const s = globalThis.__AGENTBOX_HUB_BENCH_LAB;
  if (!s) return { ok: false, res: fail('backend_unavailable', 'the lab store is not open') };
  return { ok: true, s };
}

/** Matched by name, not `instanceof`: the service is built by the custom server, the route has its own bundle. */
export function failLab(e: unknown): Response {
  const err = e as { name?: unknown; message?: unknown; runId?: unknown };
  if (err?.name === 'LabBusyError') {
    return fail('conflict', String(err.message), { runId: err.runId });
  }
  if (err?.name === 'LabMatrixError') return fail('invalid_request', String(err.message));
  if (err?.name === 'LabDisabledError') return fail('not_found', 'not found');
  return fail('internal', `lab run failed: ${e instanceof Error ? e.message : String(e)}`);
}

/** `{matrix?, providers?}` from a body or a query; a message on a bad shape. */
export function parseLabRequest(
  v: unknown,
):
  | { ok: true; matrix?: string; providers?: string[]; dryRun?: boolean }
  | { ok: false; message: string } {
  if (v === null || v === undefined) return { ok: true };
  if (typeof v !== 'object' || Array.isArray(v))
    return { ok: false, message: 'body must be an object' };
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!['matrix', 'providers', 'dryRun'].includes(k)) {
      return { ok: false, message: `unknown field ${k}` };
    }
  }
  if (o.matrix !== undefined && (typeof o.matrix !== 'string' || o.matrix.length > 2000)) {
    return { ok: false, message: 'matrix must be a string' };
  }
  if (
    o.providers !== undefined &&
    (!Array.isArray(o.providers) ||
      o.providers.length > 20 ||
      o.providers.some((p) => typeof p !== 'string' || !/^[a-z][a-z0-9:-]{0,59}$/.test(p)))
  ) {
    return { ok: false, message: 'providers must be a list of provider ids' };
  }
  // Anything but a real boolean is refused: a `"true"` read as false would start
  // a billed run when an estimate was asked for.
  if (o.dryRun !== undefined && typeof o.dryRun !== 'boolean') {
    return { ok: false, message: 'dryRun must be a boolean' };
  }
  return {
    ok: true,
    ...(o.dryRun === true ? { dryRun: true } : {}),
    ...(typeof o.matrix === 'string' && o.matrix.trim() ? { matrix: o.matrix.trim() } : {}),
    ...(Array.isArray(o.providers) && o.providers.length > 0
      ? { providers: o.providers as string[] }
      : {}),
  };
}
