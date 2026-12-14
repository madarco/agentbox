// The error envelope every hub API answer shares, whichever handler served it:
// `{ error: { code, message, details? } }` with the status this table names.
// The hand-written routes (`apps/hub/lib/envelope.ts`)
// and the contract handlers both read it, so a code has one status everywhere.
import { ORPCError } from '@orpc/contract';
import { z } from 'zod';

export const API_ERROR_STATUS = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  // Attaching to a box someone else owns: `details.owner` names them; reassign first.
  not_box_owner: 403,
  not_found: 404,
  // A known path or procedure called with the wrong HTTP method.
  method_not_allowed: 405,
  rate_limited: 429,
  payload_too_large: 413,
  // Device enrollment (RFC 8628 vocabulary): the CLI's poll keeps going on the
  // first, and stops on the other two.
  authorization_pending: 400,
  access_denied: 400,
  expired_token: 400,
  conflict: 409,
  manager_unreachable: 409,
  // The op is fine, this hub is the wrong machine for it: `details.host` names
  // the one that runs the manager, and the client retries there.
  wrong_host: 409,
  // A reassign is moving the box; attach and a second reassign wait for it.
  reassigning: 409,
  backend_unavailable: 503,
  // A site the hub calls on the caller's behalf (agent-box.sh for a usage share) failed.
  upstream_error: 502,
  internal: 500,
} as const;

export type ApiErrorCode = keyof typeof API_ERROR_STATUS;

export function isApiErrorCode(code: string): code is ApiErrorCode {
  return Object.hasOwn(API_ERROR_STATUS, code);
}

export const apiErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof apiErrorBodySchema>;

/**
 * The error map a procedure declares with `.errors(...)`: which envelope codes
 * it answers. It documents the statuses in the generated OpenAPI and types
 * `error.code` for a client; it does not restrict what a handler may throw.
 */
export function apiErrors<const C extends ApiErrorCode>(
  ...codes: C[]
): { [K in C]: { status: (typeof API_ERROR_STATUS)[K] } } {
  return Object.fromEntries(codes.map((c) => [c, { status: API_ERROR_STATUS[c] }])) as {
    [K in C]: { status: (typeof API_ERROR_STATUS)[K] };
  };
}

/** The error a handler throws: the code's own status, `details` carried as oRPC `data`. */
export function apiError(
  code: ApiErrorCode,
  message: string,
  details?: unknown,
): ORPCError<string, unknown> {
  return new ORPCError(code, {
    status: API_ERROR_STATUS[code],
    message,
    ...(details === undefined ? {} : { data: details }),
  });
}

// oRPC's own codes (a decode failure, an unknown procedure, an uncaught throw),
// spelled in the envelope's vocabulary.
const ORPC_CODE_TO_API: Record<string, ApiErrorCode> = {
  BAD_REQUEST: 'invalid_request',
  UNAUTHORIZED: 'unauthorized',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not_found',
  METHOD_NOT_SUPPORTED: 'method_not_allowed',
  CONFLICT: 'conflict',
  PAYLOAD_TOO_LARGE: 'payload_too_large',
  TOO_MANY_REQUESTS: 'rate_limited',
  INTERNAL_SERVER_ERROR: 'internal',
  NOT_IMPLEMENTED: 'internal',
  BAD_GATEWAY: 'upstream_error',
  SERVICE_UNAVAILABLE: 'backend_unavailable',
  GATEWAY_TIMEOUT: 'upstream_error',
};

function apiCodeForStatus(status: number): ApiErrorCode {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 413) return 'payload_too_large';
  if (status === 429) return 'rate_limited';
  if (status === 503) return 'backend_unavailable';
  if (status >= 500) return 'internal';
  return 'invalid_request';
}

interface IssueLike {
  message?: unknown;
}

/**
 * Any oRPC error in the envelope's terms. An input-validation failure answers
 * `invalid_request` with the first issue's message, so a schema that sets its
 * own messages keeps a hand-written route's wording; the issues themselves are
 * not echoed (the old routes never sent them).
 */
export function toApiError(error: ORPCError<string, unknown>): {
  status: number;
  body: ApiErrorBody;
} {
  if (isApiErrorCode(error.code)) {
    const details = error.data;
    return {
      status: API_ERROR_STATUS[error.code],
      body: {
        error: {
          code: error.code,
          message: error.message,
          ...(details === undefined ? {} : { details }),
        },
      },
    };
  }
  const issues = (error.data as { issues?: IssueLike[] } | undefined)?.issues;
  if (error.code === 'BAD_REQUEST' && Array.isArray(issues) && issues.length > 0) {
    const first = issues[0]?.message;
    return {
      status: API_ERROR_STATUS.invalid_request,
      body: {
        error: {
          code: 'invalid_request',
          message: typeof first === 'string' && first ? first : error.message,
        },
      },
    };
  }
  const code = ORPC_CODE_TO_API[error.code] ?? apiCodeForStatus(error.status);
  return {
    status: API_ERROR_STATUS[code],
    body: { error: { code, message: error.message } },
  };
}

/**
 * A client's view of an envelope answer: an `ORPCError` whose `code` is the
 * envelope code and whose `data` is its `details`. For `OpenAPILink`'s
 * `customErrorResponseBodyDecoder`.
 */
export function fromApiErrorBody(body: unknown, status: number): ORPCError<string, unknown> | null {
  const parsed = apiErrorBodySchema.safeParse(body);
  if (!parsed.success) return null;
  const { code, message, details } = parsed.data.error;
  return new ORPCError(code, {
    status,
    message,
    ...(details === undefined ? {} : { data: details }),
  });
}
