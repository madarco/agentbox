/**
 * Claude's session-history parser (docs/agent-history-plan.md, Phase 0 "claude").
 *
 * - The session id is the FILE STEM. A file's first lines can carry another id
 *   (a desktop continuation copies its parent's lines), so the head names the
 *   parent, never the session.
 * - `/branch` writes a new file whose lines carry `forkedFrom.sessionId`.
 * - `<id>/subagents/agent-*.jsonl` are children of session `<id>`.
 */
import {
  activityLine,
  apiErrorCategoryOfText,
  classifyApiError,
  leadingHttpStatus,
  isInjectedPrompt,
  toolActivity,
  type AgentHistoryModule,
  type ApiErrorCategory,
  type HistoryRecord,
  type ParseState,
} from '@agentbox/core';

const SUBAGENT_PATH = /(?:^|\/)([^/]+)\/subagents\/[^/]+\.jsonl$/;
const TEXT_MAX = 8_000;
const HEAD_LINES = 200;

type Json = Record<string, unknown>;

function asObj(v: unknown): Json | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function clip(s: string): string {
  return s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX)}…` : s;
}

function stemOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  return base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base;
}

function textBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      const o = asObj(b);
      return o?.type === 'text' && typeof o.text === 'string' ? o.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

/** Content blocks that are all images or documents: a prompt with nothing typed. */
function attachmentOnly(content: unknown): boolean {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((b) => {
    const t = asObj(b)?.type;
    return t === 'image' || t === 'document';
  });
}

/**
 * Whether claude, not a person, wrote this prompt. An injection's text wins
 * (a harness `<wake …>` is recorded with origin `human`); otherwise the line's
 * `origin.kind` (`human`, `task-notification`, …) unless `promptSource` says it
 * was typed, else `promptSource` alone (`system` is automated).
 */
function promptIsAutomated(line: Json, text: string): boolean {
  if (isInjectedPrompt(text)) return true;
  const kind = str(asObj(line.origin)?.kind);
  const source = str(line.promptSource);
  if (kind) return kind !== 'human' && source !== 'typed';
  return source === 'system';
}

/** The session a file's own lines belong to: its stem, or a subagent's parent dir. */
function fileSessionId(path: string): string {
  return SUBAGENT_PATH.exec(path)?.[1] ?? stemOf(path);
}

/**
 * A line copied from another session: the same rule `identify` uses for
 * lineage, another session's id on the line or in its `forkedFrom`.
 */
function copiedFrom(line: Json, sessionId: string | undefined): boolean {
  if (sessionId === undefined) return false;
  const forkedFrom = str(asObj(line.forkedFrom)?.sessionId);
  const lineSession = str(line.sessionId);
  return (
    (forkedFrom !== undefined && forkedFrom !== sessionId) ||
    (lineSession !== undefined && lineSession !== sessionId)
  );
}

/** `api-request` times kept per file, newest last: a turn's lines follow its request closely. */
const REQUEST_TIMES_KEPT = 16;

function epochMs(ts: string | undefined): number | undefined {
  const t = ts ? Date.parse(ts) : NaN;
  return Number.isFinite(t) ? t : undefined;
}

function requestTimes(state: ParseState): Record<string, number> {
  const v = state.req;
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, number>;
  const fresh: Record<string, number> = {};
  state.req = fresh;
  return fresh;
}

/**
 * A `system/api_error` line (a retry claude recovers from): the error object
 * claude serialized, read for its status, type and code only.
 */
function systemApiError(line: Json): { category: ApiErrorCategory; status?: number } {
  const err = asObj(line.error) ?? {};
  const inner = asObj(err.error);
  const status = num(err.status) || num(err.statusCode) || num(line.status) || undefined;
  const type = str(asObj(inner?.error)?.type) ?? str(inner?.type) ?? str(err.type);
  const code = str(asObj(err.cause)?.code) ?? str(err.code) ?? str(asObj(line.cause)?.code);
  const text = str(err.message) ?? str(line.content) ?? str(line.message);
  return {
    category: classifyApiError({
      ...(status ? { status } : {}),
      ...(type ? { type } : {}),
      ...(code ? { code } : {}),
      ...(text ? { text } : {}),
    }),
    ...(status ? { status } : {}),
  };
}

/**
 * An `assistant` line with `isApiErrorMessage` (the error claude showed, the
 * turn ended). Measured: `error: rate_limit` with the plan's limit text is a
 * 429 `usage_limit_reached`, not throttling.
 */
function assistantApiError(
  line: Json,
  content: unknown,
): { category: ApiErrorCategory; status?: number } | null {
  const error = str(line.error);
  if (error === 'max_output_tokens') return null;
  const text = textBlocks(content);
  const status = leadingHttpStatus(text.replace(/^API Error:\s*/, ''));
  const st = status ? { status } : {};
  // `rate_limit` is the subscription's usage limit when the text says so (the
  // measured case); on an API-key login, which has no plan limit, it is a 429
  // whose retries ran out.
  if (error === 'rate_limit') {
    return {
      category: apiErrorCategoryOfText(text) === 'plan-limit' ? 'plan-limit' : 'rate-limit',
      ...st,
    };
  }
  if (error === 'billing_error') return { category: 'plan-limit', ...st };
  if (error === 'authentication_failed') return { category: 'auth', ...st };
  const fromText = classifyApiError({ ...st, text });
  return {
    category: fromText !== 'unknown' || !error ? fromText : classifyApiError({ type: error }),
    ...st,
  };
}

/**
 * Records for one parsed line at byte offset `at`. With `sessionId` (the
 * file's session), usage on a line copied from another session (a `/branch`
 * copy carries `forkedFrom`, a desktop continuation the parent's id) is
 * dropped: the parent session already counted it.
 */
export function claudeLineRecords(
  line: Json,
  at: number,
  sessionId?: string,
  state: ParseState = {},
  subagent = false,
): HistoryRecord[] {
  const ts = str(line.timestamp);
  const out: HistoryRecord[] = [];
  const type = line.type;
  if (type === 'custom-title') {
    const title = str(line.customTitle) ?? str(line.title);
    if (title) {
      // A `/rename` wins over the AI title for the rest of the file, the way
      // Claude shows it: an `ai-title` written after it does not replace it.
      state.customTitle = true;
      out.push({ kind: 'meta', title, ...(ts ? { ts } : {}), at });
    }
    return out;
  }
  if (type === 'ai-title') {
    const title = str(line.aiTitle);
    if (title && state.customTitle !== true && !subagent) {
      out.push({ kind: 'meta', title, ...(ts ? { ts } : {}), at });
    }
    return out;
  }
  if (type === 'api-request') {
    const id = str(line.id);
    const t = epochMs(ts);
    if (id && t !== undefined) {
      const req = requestTimes(state);
      req[id] = t;
      const ids = Object.keys(req);
      for (const k of ids.slice(0, Math.max(0, ids.length - REQUEST_TIMES_KEPT))) delete req[k];
    }
    return out;
  }
  if (type === 'system' && line.subtype === 'api_error') {
    if (!copiedFrom(line, sessionId)) {
      const e = systemApiError(line);
      const model = typeof state.model === 'string' ? state.model : undefined;
      out.push({
        kind: 'api-error',
        ...e,
        fatal: false,
        ...(model ? { model } : {}),
        ...(ts ? { ts } : {}),
        at,
      });
    }
    return out;
  }
  const message = asObj(line.message);
  if (!message) return out;
  if (type === 'user') {
    // The next request goes out after this line: the start of a turn whose
    // `api-request` line is missing (older claude).
    const t = epochMs(ts);
    if (t !== undefined) state.userMs = t;
    // A tool result ends its call. Text riding on that line is context the
    // harness attached, not a prompt.
    if (Array.isArray(message.content)) {
      const results = message.content.filter((b) => asObj(b)?.type === 'tool_result').length;
      for (let i = 0; i < results; i++) out.push({ kind: 'result', ...(ts ? { ts } : {}), at });
      if (results > 0) return out;
    }
    // Not prompts: the harness's own lines, the summary a compaction writes,
    // and the marker of an interrupt.
    if (line.isMeta === true || line.isCompactSummary === true) return out;
    // A prompt with no text (an image, a file) still starts a turn.
    const text =
      textBlocks(message.content).trim() || (attachmentOnly(message.content) ? '[attachment]' : '');
    if (text && !text.startsWith('[Request interrupted by user')) {
      const auto = promptIsAutomated(line, text);
      out.push({ kind: 'turn', role: 'user', text: clip(text), ...(ts ? { ts } : {}), at, auto });
    }
    return out;
  }
  if (type === 'assistant') {
    const text = textBlocks(message.content).trim();
    if (text) {
      out.push({ kind: 'turn', role: 'assistant', text: clip(text), ...(ts ? { ts } : {}), at });
    }
    let activity = text ? activityLine(text) : '';
    if (Array.isArray(message.content)) {
      for (const b of message.content) {
        const o = asObj(b);
        const name = o?.type === 'tool_use' ? str(o.name) : undefined;
        if (!name) continue;
        out.push({ kind: 'tool', name, ...(ts ? { ts } : {}), at });
        activity = toolActivity(name, o?.input);
      }
    }
    if (activity) out.push({ kind: 'activity', text: activity, ...(ts ? { ts } : {}), at });
    const usage = asObj(message.usage);
    const messageId = str(message.id);
    const copied = copiedFrom(line, sessionId);
    // A refused credential: the line claude writes for a dead login, setup
    // token or API key alike (measured, docs/credentials-tui-plan.md). A copy
    // of another session's refusal says nothing about this one's credential.
    if (line.isApiErrorMessage === true && line.error === 'authentication_failed' && !copied) {
      out.push({ kind: 'auth', error: 'authentication_failed', ...(ts ? { ts } : {}), at });
    }
    const model = str(message.model);
    if (line.isApiErrorMessage === true && !copied) {
      const e = assistantApiError(line, message.content);
      // The error line's model is `<synthetic>`: name the model the session was on.
      const onModel = typeof state.model === 'string' ? state.model : undefined;
      if (e) {
        out.push({
          kind: 'api-error',
          ...e,
          fatal: true,
          ...(onModel ? { model: onModel } : {}),
          ...(ts ? { ts } : {}),
          at,
        });
      }
    }
    if (model && model !== '<synthetic>') {
      state.model = model;
      const outputTokens = num(usage?.output_tokens);
      const requestRef = str(line.requestRef);
      const endMs = epochMs(ts);
      const startMs =
        (requestRef ? requestTimes(state)[requestRef] : undefined) ??
        (typeof state.userMs === 'number' ? state.userMs : undefined);
      if (
        messageId &&
        !copied &&
        outputTokens > 0 &&
        endMs !== undefined &&
        startMs !== undefined &&
        endMs > startMs
      ) {
        out.push({
          kind: 'throughput',
          turnId: `${messageId}:${requestRef ?? ''}`,
          model,
          outputTokens,
          startMs,
          endMs,
          ...(ts ? { ts } : {}),
          at,
        });
      }
    }
    if (usage && messageId && !copied) {
      out.push({
        kind: 'usage',
        messageId,
        ...(model ? { model } : {}),
        inputTokens: num(usage.input_tokens),
        outputTokens: num(usage.output_tokens),
        cacheReadTokens: num(usage.cache_read_input_tokens),
        cacheWriteTokens: num(usage.cache_creation_input_tokens),
        ...(ts ? { ts } : {}),
        at,
      });
      // The main thread's context fill; a subagent's context is its own.
      if (!subagent) {
        const tokens =
          num(usage.input_tokens) +
          num(usage.cache_read_input_tokens) +
          num(usage.cache_creation_input_tokens);
        if (tokens > 0) out.push({ kind: 'context', tokens, ...(ts ? { ts } : {}), at });
      }
    }
  }
  return out;
}

export const claudeHistoryModule: AgentHistoryModule = {
  id: 'claude',
  // 2: usage on lines copied from another session is no longer counted.
  // 3: `ai-title`, the working-on line and context fill (live status).
  // 4: `auth` records (a refused credential, never on a copied line).
  // 6: `auto` on user rows (an injected prompt), `result` rows for tool
  // results, no row for a compact summary or an interrupt marker.
  // 7: `throughput` and `api-error` records (benchmark Phase 3); the hub keeps
  // the max token counts of a message's lines.
  // 8: `error: rate_limit` is `plan-limit` only with the plan's limit text.
  parserVersion: 8,
  // 7 and 8 change only records kept for `perf.retentionDays`, plus 7's usage
  // max: a session already at 6 is re-parsed only if it was active in that
  // window. Older ones keep the first line's usage count (decided in the PR
  // #544 review: Claude 2.1.326+ writes the final count on every line).
  recentReparseFrom: 6,

  identify(head, path) {
    const sub = SUBAGENT_PATH.exec(path);
    if (sub) return { sessionId: sub[1]!, child: true };
    const sessionId = stemOf(path);
    if (!sessionId) return null;
    let foreign: string | undefined;
    const lines = Buffer.from(head).toString('utf8').split('\n').slice(0, HEAD_LINES);
    for (const raw of lines) {
      let line: Json | undefined;
      try {
        line = asObj(JSON.parse(raw));
      } catch {
        continue;
      }
      if (!line) continue;
      const forked = str(asObj(line.forkedFrom)?.sessionId);
      if (forked && forked !== sessionId) return { sessionId, parentSessionId: forked };
      const sid = str(line.sessionId);
      if (sid && sid !== sessionId) foreign ??= sid;
    }
    return foreign ? { sessionId, parentSessionId: foreign } : { sessionId };
  },

  parse(chunk, state) {
    const carry = typeof state.partial === 'string' ? Buffer.from(state.partial, 'base64') : null;
    const buf = carry ? Buffer.concat([carry, Buffer.from(chunk.bytes)]) : Buffer.from(chunk.bytes);
    const base = chunk.offset - (carry?.length ?? 0);
    const records: HistoryRecord[] = [];
    const sessionId = fileSessionId(chunk.path);
    const subagent = SUBAGENT_PATH.test(chunk.path);
    const next: ParseState = state.customTitle === true ? { customTitle: true } : {};
    // A turn's request, its lines and the model it ran on can sit in different chunks.
    for (const k of ['req', 'userMs', 'model'] as const) {
      if (state[k] !== undefined) next[k] = state[k];
    }
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(0x0a, start);
      if (nl === -1) break;
      const raw = buf.subarray(start, nl).toString('utf8');
      if (raw.trim()) {
        try {
          const line = asObj(JSON.parse(raw));
          if (line) {
            records.push(...claudeLineRecords(line, base + start, sessionId, next, subagent));
          }
        } catch {
          /* a non-JSON line is kept in raw, skipped here */
        }
      }
      start = nl + 1;
    }
    if (start < buf.length) next.partial = buf.subarray(start).toString('base64');
    return { records, state: next };
  },
};
