// The usage procedures: token usage, the usage dashboard's stats, other PCs'
// contributions and public usage shares. Served at /api/v1/usage/* and
// /api/rpc/usage/* (lib/orpc-handlers.ts).
//
// Inputs reach the handlers as sent (the contract's `asReturned`): every check below
// is the old route's, in its order and with its message. Contributions, the
// pusher and the shares are files of this machine: not scoped by organization.
import { homedir } from 'node:os';
import { ORPCError } from '@orpc/server';
import { loadEffectiveConfig } from '@agentbox/config';
import { apiError } from '@agentbox/hub-api';
import { queryParam } from '@/app/(history)/lib/procedures';
import { USAGE_DIMENSIONS, type UsageDimension } from '@/app/(history)/lib/history';
import { intParam } from '@/lib/int-param';
import { hub } from '@/lib/orpc';
import { UsageShare } from '@agentbox/usage-view';
import { renderShareCard } from './share-image';
import { shareStore } from './share-store';
import {
  ShareError,
  deleteUsageShare,
  listUsageShares,
  parseShareEndpoint,
  postUsageShare,
  previewUsageShare,
} from './usage-share';
import { parseUsageStatsQuery, usageStats } from './usage-stats';
import { hubUsageStatsDeps } from './usage-stats-deps';

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function params(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
}

/** A share's refusal in the envelope; `details.retryAfter` becomes the route's Retry-After header. */
function shareError(e: unknown): ORPCError<string, unknown> {
  if (e instanceof ORPCError) return e;
  if (e instanceof ShareError) {
    return e.retryAfter === undefined
      ? apiError(e.code, e.message)
      : apiError(e.code, e.message, { retryAfter: e.retryAfter });
  }
  return apiError('internal', `usage share failed: ${message(e)}`);
}

/** Usage stats read session history, the activity ledger, or both. */
const withStatsSource = hub.middleware(async ({ next }) => {
  if (!globalThis.__AGENTBOX_HUB_HISTORY && !globalThis.__AGENTBOX_HUB_ACTIVITY) {
    throw apiError(
      'backend_unavailable',
      'neither session history nor the activity ledger is enabled',
    );
  }
  return next();
});

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** An ISO time or a duration back from `now`, as epoch ms; null when unparseable. */
function timeParam(raw: string, now: number): number | null {
  const rel = /^(\d+)([mhdw])$/.exec(raw.trim());
  if (rel) return now - Number(rel[1]) * UNIT_MS[rel[2]!]!;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * The hub machine's own `share.endpoint`, from its global config only: an
 * agentbox.yaml found above $HOME must not redirect a share. A config that
 * can't be read is an error, never a silent fall back to the public site.
 */
async function endpoint(): Promise<string | undefined> {
  try {
    const c = await loadEffectiveConfig(homedir());
    return c.layers.global.values.share?.endpoint;
  } catch (e) {
    throw new ShareError(
      'backend_unavailable',
      `the hub's config could not be read, so share.endpoint is unknown: ${message(e)}`,
    );
  }
}

const bodyStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

const u = hub.usage;

export const usageRouter = hub.usage.router({
  tokens: u.tokens.handler(async ({ context, input }) => {
    const history = globalThis.__AGENTBOX_HUB_HISTORY;
    if (!history) {
      throw apiError('backend_unavailable', 'session history is not enabled on this hub');
    }
    const p = params(input);
    const str = (k: string): string | undefined => queryParam(p[k])?.trim() || undefined;

    const by = (str('by') ?? '')
      .split(',')
      .map((d) => d.trim())
      .filter(Boolean);
    const bad = by.find((d) => !(USAGE_DIMENSIONS as readonly string[]).includes(d));
    if (bad) {
      throw apiError('invalid_request', `by: unknown dimension "${bad}"`, {
        dimensions: USAGE_DIMENSIONS,
      });
    }
    if (new Set(by).size > 2) throw apiError('invalid_request', 'by takes at most two dimensions');

    const now = Date.now();
    const window: { sinceMs?: number; untilMs?: number } = {};
    for (const k of ['since', 'until'] as const) {
      const raw = str(k);
      if (!raw) continue;
      const ms = timeParam(raw, now);
      if (ms === null) {
        throw apiError('invalid_request', `${k} must be an ISO-8601 time or a duration like 7d`);
      }
      window[k === 'since' ? 'sinceMs' : 'untilMs'] = ms;
    }

    const tz = Number(str('tzOffset') ?? 0);
    if (!Number.isInteger(tz) || Math.abs(tz) > 14 * 60) {
      throw apiError('invalid_request', 'tzOffset must be whole minutes between -840 and 840');
    }
    const limit = intParam(queryParam(p.limit), 200, 1);
    if (limit === null) throw apiError('invalid_request', 'limit must be a positive integer');

    const filters: Record<string, string> = {};
    for (const k of ['agent', 'account', 'box', 'project', 'host', 'model'] as const) {
      const v = str(k);
      if (v) filters[k] = v;
    }
    const report = await history.usage({
      ...filters,
      ...window,
      scope: context.tenant,
      by: by as UsageDimension[],
      tzOffsetMin: tz,
      limit,
    });
    return {
      by,
      since: window.sinceMs !== undefined ? new Date(window.sinceMs).toISOString() : null,
      until: window.untilMs !== undefined ? new Date(window.untilMs).toISOString() : null,
      tzOffset: tz,
      ...report,
    };
  }),

  stats: u.stats.use(withStatsSource).handler(async ({ context, input }) => {
    const p = params(input);
    const str = (k: string): string | undefined => queryParam(p[k])?.trim() || undefined;
    try {
      const parsed = parseUsageStatsQuery(
        {
          since: str('since'),
          until: str('until'),
          tz: str('tz'),
          range: str('range'),
          subscription: str('subscription'),
          day: str('day'),
        },
        Date.now(),
      );
      if (!parsed.ok) throw apiError('invalid_request', parsed.message);
      return await usageStats(hubUsageStatsDeps(context.tenant), parsed.query);
    } catch (e) {
      if (e instanceof ORPCError) throw e;
      throw apiError('backend_unavailable', `usage stats could not be read: ${message(e)}`);
    }
  }),

  contributions: u.contributions.handler(async () => {
    const store = globalThis.__AGENTBOX_HUB_USAGE_CONTRIBUTIONS;
    if (!store) throw apiError('backend_unavailable', 'this hub takes no usage contributions');
    return { machines: await store.info() };
  }),

  sync: u.sync.handler(async ({ input }) => {
    const pusher = globalThis.__AGENTBOX_HUB_USAGE_PUSHER;
    if (!pusher) throw apiError('backend_unavailable', 'this hub has no usage contribution pusher');
    const full = queryParam(params(params(input).query).full) === '1';
    const r = await pusher.syncNow({ full });
    if (r.status === 'failed') {
      throw apiError('backend_unavailable', `usage contribution not pushed: ${r.error}`, r);
    }
    return r;
  }),

  shares: u.shares.handler(async () => {
    try {
      // Listing and deleting past shares needs no endpoint: a bad share.endpoint is
      // reported, not allowed to hide the shares already published.
      let url: string | null = null;
      let endpointError: string | null = null;
      try {
        url = parseShareEndpoint(await endpoint()).href;
      } catch (e) {
        endpointError = message(e);
      }
      return {
        endpoint: url,
        ...(endpointError ? { endpointError } : {}),
        shares: await listUsageShares(shareStore),
        lastName: await shareStore.lastName(),
      };
    } catch (e) {
      throw shareError(e);
    }
  }),

  share: u.share.use(withStatsSource).handler(async ({ context, input }) => {
    if (context.invalidJsonBody) throw apiError('invalid_request', 'body is not valid JSON');
    // An empty body was `{}` to the old route.
    const raw: unknown = input === undefined ? {} : input;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw apiError('invalid_request', 'body must be a JSON object');
    }
    const b = raw as Record<string, unknown>;
    if (b.preview !== undefined && typeof b.preview !== 'boolean') {
      throw apiError('invalid_request', 'preview must be a boolean');
    }
    const parsed = parseUsageStatsQuery(
      {
        since: bodyStr(b.since),
        until: bodyStr(b.until),
        tz: bodyStr(b.tz),
        range: bodyStr(b.range),
        subscription: bodyStr(b.subscription),
      },
      Date.now(),
    );
    if (!parsed.ok) throw apiError('invalid_request', parsed.message);
    const deps = {
      // Other PCs' contributions included, as on the page: a share is the page's numbers.
      stats: () => usageStats(hubUsageStatsDeps(context.tenant), parsed.query),
      endpoint,
      store: shareStore,
    };
    try {
      if (b.preview === true) {
        return { status: 200 as const, body: { ...(await previewUsageShare(deps, b.name)) } };
      }
      return { status: 201 as const, body: await postUsageShare(deps, b.name, b.share) };
    } catch (e) {
      throw shareError(e);
    }
  }),

  shareImage: u.shareImage.handler(async ({ input }) => {
    const parsed = UsageShare.safeParse(input.share);
    if (!parsed.success) {
      throw apiError('invalid_request', `invalid share: ${parsed.error.issues[0]?.message ?? ''}`);
    }
    try {
      const card = await renderShareCard(parsed.data, input.format ?? 'wide');
      return { ...card, png: card.png.toString('base64') };
    } catch (e) {
      throw apiError('backend_unavailable', `image not made: ${message(e)}`);
    }
  }),

  deleteShare: u.deleteShare.handler(async ({ input }) => {
    try {
      return await deleteUsageShare({ store: shareStore }, input.id);
    } catch (e) {
      throw shareError(e);
    }
  }),
});
