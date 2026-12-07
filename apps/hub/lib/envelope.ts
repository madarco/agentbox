// One consistent JSON envelope for the whole public API. Success returns the
// resource/collection directly (stable, documented shapes); errors always return
// `{ error: { code, message, details? } }` with a correct HTTP status — never the
// exit-code-coupled statuses the internal relay surface uses.

import { API_ERROR_STATUS, type ApiErrorCode } from '@agentbox/hub-api';

export type { ApiErrorCode };

/** The 503 message of a route whose data lives in custody, on a hub without it. */
export const CUSTODY_UNAVAILABLE = 'custody is not enabled on this hub';

// One table for the hand-written routes and the contract handlers alike
// (packages/hub-api/src/errors.ts).
const STATUS_HINT: Record<ApiErrorCode, number> = API_ERROR_STATUS;

export function ok(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

export function fail(code: ApiErrorCode, message: string, details?: unknown): Response {
  const status = STATUS_HINT[code];
  return Response.json(
    { error: { code, message, ...(details === undefined ? {} : { details }) } },
    { status },
  );
}

/**
 * A manager op's refusal. `wrong_host` keeps its `details.host` so the client
 * can retry against the hub on that machine; everything else falls through to
 * the not-found/conflict split.
 */
export function failFromManager(
  res: { error: string; code?: string; details?: unknown },
  extra?: unknown,
): Response {
  if (res.code === 'wrong_host') return fail('wrong_host', res.error, res.details);
  if (res.code === 'manager_unreachable') {
    return fail('manager_unreachable', res.error, res.details);
  }
  return failFromAction(res.error, extra);
}

// Map a backend ActionResult error into an envelope. Genuine missing-resource
// errors become 404; everything else is a 409 conflict (the op was rejected by
// the provider/state, not a client-input problem). The match is intentionally
// narrow — the backend's real not-found strings are "box not found: …",
// "unknown project/workspace/task/job/manager …", and "no pending approval". A bare
// "unknown" (e.g. a Docker
// "unknown flag" / "unknown: not found" daemon message) must NOT be mistaken for
// a 404, or an operational failure would masquerade as a missing resource.
export function failFromAction(error: string, details?: unknown): Response {
  return fail(actionErrorCode(error), error, details);
}

/** The code `failFromAction` answers a backend refusal with, for contract handlers. */
export function actionErrorCode(error: string): 'not_found' | 'conflict' {
  const notFound =
    /\b(not found|no such|does not exist)\b/i.test(error) ||
    /\bunknown (project|box|workspace|task|job|manager)\b/i.test(error) ||
    /no pending approval/i.test(error);
  return notFound ? 'not_found' : 'conflict';
}
