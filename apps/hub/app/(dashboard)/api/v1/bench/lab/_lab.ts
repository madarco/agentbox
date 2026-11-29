import { fail } from '../../lib/envelope';

export function lab() {
  return globalThis.__AGENTBOX_HUB_BENCH_LAB;
}

export const unavailable = (): Response =>
  fail('backend_unavailable', 'lab benchmark runs are not available on this hub');

/** Matched by name, not `instanceof`: the service is built by the custom server, the route has its own bundle. */
export function failLab(e: unknown): Response {
  const err = e as { name?: unknown; message?: unknown; runId?: unknown };
  if (err?.name === 'LabBusyError') {
    return fail('conflict', String(err.message), { runId: err.runId });
  }
  if (err?.name === 'LabMatrixError') return fail('invalid_request', String(err.message));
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
