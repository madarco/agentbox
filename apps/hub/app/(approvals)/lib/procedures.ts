// The approvals procedures (list and answer the host actions boxes wait on) and
// the activity ledger's read. Served at /api/v1/approvals/*, /api/v1/activity
// and /api/rpc/{approvals,activity}/* (lib/orpc-handlers.ts).
import { ACTIVITY_EVENT_TYPE_VALUES, apiError } from '@agentbox/hub-api';
import type { ActivityType } from '@agentbox/relay';
import { timeParam } from '@/lib/time-param';
import { redactRepoUrlsForRole } from '@/lib/box-redaction';
import { hub } from '@/lib/orpc';
import { approvalsForCaller } from './approval-owners';
import { mayAnswerFor } from '@/app/(mcp)/lib/request-access';

const withBackend = hub.middleware(async ({ next }) => {
  const backend = globalThis.__AGENTBOX_HUB_BACKEND;
  if (!backend)
    throw apiError('backend_unavailable', 'hub backend unavailable (run the hub server)');
  return next({ context: { backend } });
});

/** After the 503, before the body's own checks: the order the hand-written route kept. */
const jsonObjectBody = hub.middleware(async ({ context, next }) => {
  if (context.invalidJsonBody) throw apiError('invalid_request', 'body is not valid JSON');
  if (context.nonObjectJsonBody) throw apiError('invalid_request', 'body must be a JSON object');
  return next();
});

/** The store the custom server opened (`__AGENTBOX_HUB_ACTIVITY`); Next bundles its own relay copy. */
const withLedger = hub.middleware(async ({ next }) => {
  const ledger = globalThis.__AGENTBOX_HUB_ACTIVITY;
  if (!ledger) {
    throw apiError('backend_unavailable', 'the activity ledger is not enabled on this hub');
  }
  return next({ context: { ledger } });
});

const MAX_LIMIT = 50_000;
const EVENT_TYPES: readonly string[] = ACTIVITY_EVENT_TYPE_VALUES;

/** A blank value is absent, as the hand-written route read `?k=`. */
const present = (v: string | undefined): string | undefined => v?.trim() || undefined;

function limitParam(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return 1000;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

export const approvalsRouter = hub.approvals.router({
  list: hub.approvals.list.handler(async ({ context }) => ({
    approvals: await approvalsForCaller(context),
  })),

  answer: hub.approvals.answer
    .use(withBackend)
    .use(jsonObjectBody)
    .handler(async ({ context, input }) => {
      // An MCP project request's approval is answered by the request logic,
      // so a conflict or a missing permission is this call's error.
      const requests = globalThis.__AGENTBOX_HUB_MCP_PROXY?.requests;
      if (requests && input.cancelled !== true) {
        let mcp: Awaited<ReturnType<typeof requests.answerFromApproval>>;
        try {
          mcp = await requests.answerFromApproval(input.id, input.answer, {
            organizationId: context.organizationId,
            answeredBy: context.userId,
            mayAnswer: mayAnswerFor(context),
          });
        } catch (err) {
          if (err instanceof Error && err.name === 'McpRequestError') {
            const code = (
              err as Error & {
                code: 'invalid_request' | 'forbidden' | 'not_found' | 'conflict';
              }
            ).code;
            throw apiError(code, err.message);
          }
          throw err;
        }
        if (mcp.handled) {
          return {
            ok: true as const,
            ...(mcp.missingSecrets.length > 0 ? { missingSecrets: mcp.missingSecrets } : {}),
          };
        }
      }
      const res = await context.backend.answerApproval(
        input.id,
        input.answer,
        input.cancelled === true ? true : undefined,
        input.openedByClient === true ? true : undefined,
        context.tenant,
        context.userId,
        input.openIn,
      );
      if (!res.ok) {
        // The not-found split of the hand-written routes' failFromAction.
        throw apiError(
          /no pending approval/i.test(res.error) ? 'not_found' : 'conflict',
          res.error,
        );
      }
      return { ok: true as const };
    }),
});

export const activityRouter = hub.activity.router({
  list: hub.activity.list.use(withLedger).handler(async ({ context, input }) => {
    const now = Date.now();
    const window: { sinceMs?: number; untilMs?: number } = {};
    for (const k of ['since', 'until'] as const) {
      const raw = present(input[k]);
      if (!raw) continue;
      const ms = timeParam(raw, now);
      if (ms === null) {
        throw apiError('invalid_request', `${k} must be an ISO-8601 time or a duration like 7d`);
      }
      window[k === 'since' ? 'sinceMs' : 'untilMs'] = ms;
    }
    const types = (present(input.type) ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const bad = types.find((t) => !EVENT_TYPES.includes(t));
    if (bad) {
      throw apiError('invalid_request', `type: unknown event type "${bad}"`, {
        types: EVENT_TYPES,
      });
    }
    const order = present(input.order) ?? 'asc';
    if (order !== 'asc' && order !== 'desc') {
      throw apiError('invalid_request', 'order must be asc or desc');
    }
    const limit = limitParam(input.limit);
    if (limit === null || limit > MAX_LIMIT) {
      throw apiError('invalid_request', `limit must be an integer from 1 to ${String(MAX_LIMIT)}`);
    }
    const box = present(input.box);

    let events;
    try {
      events = await context.ledger.list(
        {
          ...window,
          ...(types.length ? { types: types as ActivityType[] } : {}),
          ...(box ? { boxId: box } : {}),
          order,
          limit,
        },
        context.tenant,
      );
    } catch (e) {
      throw apiError(
        'backend_unavailable',
        `the activity ledger could not be read: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    return {
      since: window.sinceMs !== undefined ? new Date(window.sinceMs).toISOString() : null,
      until: window.untilMs !== undefined ? new Date(window.untilMs).toISOString() : null,
      events: redactRepoUrlsForRole(events, context.role),
      truncated: events.length === limit,
    };
  }),
});
