/**
 * Model API error categories (docs/sandbox-benchmark-plan.md, Phase 3). The
 * agent parsers read an error's status, type, code and text only to pick one
 * of these; the text itself is never stored.
 */

export const API_ERROR_CATEGORIES = [
  /** The subscription's usage limit (a 429 that is the plan, not throttling). */
  'plan-limit',
  /** A 429 that is throttling. */
  'rate-limit',
  /** 529, `overloaded_error`, codex `server_overloaded`. */
  'overloaded',
  /** Any other 5xx. */
  'server-error',
  'connection',
  'timeout',
  'auth',
  /** A 4xx the request itself caused (too long, malformed). */
  'invalid-request',
  'unknown',
] as const;

export type ApiErrorCategory = (typeof API_ERROR_CATEGORIES)[number];

export function isApiErrorCategory(s: unknown): s is ApiErrorCategory {
  return typeof s === 'string' && (API_ERROR_CATEGORIES as readonly string[]).includes(s);
}

const PLAN_LIMIT =
  /usage[ _-]?limit|(?:hour|weekly|daily|monthly|session) limit reached|hit your (?:usage )?limit|out of (?:extra )?usage|plan limit|insufficient[ _-]quota|exceeded your (?:current )?quota|credit balance/;

/** A category from an HTTP status alone; null when the status says nothing. */
export function apiErrorCategoryOfStatus(status: number | undefined): ApiErrorCategory | null {
  if (status === undefined || !Number.isFinite(status)) return null;
  if (status === 401 || status === 403) return 'auth';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 429) return 'rate-limit';
  if (status === 529) return 'overloaded';
  if (status >= 500 && status < 600) return 'server-error';
  if (status >= 400 && status < 500) return 'invalid-request';
  return null;
}

/** A category from an API error `type` (Anthropic's `overloaded_error`, ...). */
function categoryOfType(type: string): ApiErrorCategory | null {
  const t = type.toLowerCase();
  if (t.includes('overloaded')) return 'overloaded';
  if (t.includes('rate_limit') || t.includes('ratelimit')) return 'rate-limit';
  if (t.includes('timeout')) return 'timeout';
  if (t.includes('authentication') || t.includes('permission') || t.includes('unauthori')) {
    return 'auth';
  }
  if (t.includes('invalid_request') || t.includes('bad_request')) return 'invalid-request';
  if (t === 'api_error' || t.includes('server_error') || t.includes('internal')) {
    return 'server-error';
  }
  if (t.includes('connection') || t.includes('network')) return 'connection';
  return null;
}

/** A category from free text (an error message or an error code). */
export function apiErrorCategoryOfText(text: string | undefined): ApiErrorCategory | null {
  if (!text) return null;
  const t = text.toLowerCase();
  if (PLAN_LIMIT.test(t)) return 'plan-limit';
  if (t.includes('overloaded') || /\b529\b/.test(t)) return 'overloaded';
  if (/rate[ _-]?limit|too many requests|\b429\b/.test(t)) return 'rate-limit';
  if (/timed? ?out|timeout|etimedout|deadline exceeded/.test(t)) return 'timeout';
  if (
    /econnreset|econnrefused|enotfound|eai_again|epipe|ehostunreach|enetunreach|socket hang up|fetch failed|connection|network|und_err|stream disconnected/.test(
      t,
    )
  ) {
    return 'connection';
  }
  if (/\b40[13]\b|unauthori[sz]ed|authentication|invalid (?:x-)?api[ _-]?key|forbidden/.test(t)) {
    return 'auth';
  }
  if (/\b5\d\d\b|internal server error|server error|bad gateway|service unavailable/.test(t)) {
    return 'server-error';
  }
  if (/\b4\d\d\b|invalid[ _]request|bad request|context (?:length|window)|too long/.test(t)) {
    return 'invalid-request';
  }
  return null;
}

/** A status at the start of a message (`429 {"type":"error",...}`). */
export function leadingHttpStatus(text: string | undefined): number | undefined {
  const m = text ? /^\s*(?:API Error:\s*)?(\d{3})\b/.exec(text) : null;
  return m ? Number(m[1]) : undefined;
}

/**
 * One error, from whatever the agent recorded. The type wins over the status
 * (an Anthropic 529 and 503 both say `overloaded_error`), the status over the
 * text, and a 429 whose text names the plan's usage limit is `plan-limit`.
 */
export function classifyApiError(e: {
  status?: number;
  type?: string;
  code?: string;
  text?: string;
}): ApiErrorCategory {
  const fromText = apiErrorCategoryOfText(e.text);
  if (fromText === 'plan-limit' || (e.type && PLAN_LIMIT.test(e.type.toLowerCase()))) {
    return 'plan-limit';
  }
  return (
    (e.type ? categoryOfType(e.type) : null) ??
    apiErrorCategoryOfStatus(e.status) ??
    apiErrorCategoryOfText(e.code) ??
    fromText ??
    'unknown'
  );
}
