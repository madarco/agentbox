/**
 * Codex's session-history parser (docs/agent-history-plan.md, Phase 0 "codex").
 *
 * A rollout is `sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`, one
 * `{timestamp, type, payload}` record per line. The session id is the uuid the
 * file name ends with (= `session_meta.payload.id`); the name is used because
 * the first record carries the full base instructions and can outgrow the
 * first frame. Lineage: `forked_from_id`, `parent_thread_id`, or a sub-agent's
 * `source.subagent.thread_spawn.parent_thread_id`.
 *
 * User turns come from `response_item` messages (minus the context codex
 * injects as user messages), so the `event_msg` copies are skipped. Usage comes
 * from `token_usage_record`, one per Responses API response.
 */
import {
  activityLine,
  apiErrorCategoryOfStatus,
  asObject,
  clipText,
  finiteNumber,
  headJsonLines,
  nonEmptyString,
  parseJsonlChunk,
  toolActivity,
  type AgentHistoryModule,
  type ApiErrorCategory,
  type HistoryLimitWindow,
  type HistoryRecord,
  type JsonObject,
  type ParseState,
} from '@agentbox/core';

/** `agentbox-history/<uuid>.index.jsonl`: this session's `session_index.jsonl` rows. */
const INDEX_FILE = /(?:^|\/)([^/]+)\.index\.jsonl$/;

const ROLLOUT_ID =
  /-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$/;

/** A user-role message codex wrote itself (environment, AGENTS.md, permissions). */
function injected(text: string): boolean {
  const t = text.trimStart();
  return t.startsWith('<') || t.startsWith('# AGENTS.md') || t.startsWith('AGENTS.md');
}

function contentText(content: unknown, type: string): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      const o = asObject(b);
      return o && o.type === type && typeof o.text === 'string' ? o.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

function parentOf(meta: JsonObject): string | undefined {
  const spawn = asObject(asObject(asObject(meta.source)?.subagent)?.thread_spawn);
  return (
    nonEmptyString(meta.forked_from_id) ??
    nonEmptyString(meta.parent_thread_id) ??
    nonEmptyString(spawn?.parent_thread_id)
  );
}

/**
 * A command's working-on line: codex's own parse of it (a read names its file),
 * else the argv. Either way only the program and a plain first argument of a
 * command are shown (`commandSummary`), never a script, heredoc or env value.
 */
function commandActivity(p: JsonObject): string {
  if (Array.isArray(p.parsed_cmd)) {
    for (const c of p.parsed_cmd) {
      const o = asObject(c);
      const type = nonEmptyString(o?.type) ?? 'exec';
      const name = nonEmptyString(o?.name);
      if (type === 'read' && name) return toolActivity(type, { path: name });
      const cmd = nonEmptyString(o?.cmd);
      if (cmd) return toolActivity(type, { command: cmd });
    }
  }
  const argv = Array.isArray(p.command) ? p.command : undefined;
  return argv ? toolActivity('exec', { command: argv }) : '';
}

/**
 * `token_count`: `total_token_usage` is the session's cumulative count;
 * `last_token_usage.input_tokens` against `model_context_window` is the
 * context fill.
 */
function tokenCountRecords(p: JsonObject, tsPart: { ts?: string }, at: number): HistoryRecord[] {
  const info = asObject(p.info);
  if (!info) return [];
  const out: HistoryRecord[] = [];
  const total = asObject(info.total_token_usage);
  if (total) {
    const cached = finiteNumber(total.cached_input_tokens);
    out.push({
      kind: 'totals',
      inputTokens: Math.max(0, finiteNumber(total.input_tokens) - cached),
      outputTokens: finiteNumber(total.output_tokens),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
      reasoningTokens: finiteNumber(total.reasoning_output_tokens),
      ...tsPart,
      at,
    });
  }
  const last = asObject(info.last_token_usage);
  const tokens = finiteNumber(last?.input_tokens);
  const window = finiteNumber(info.model_context_window);
  if (tokens > 0) {
    out.push({ kind: 'context', tokens, ...(window > 0 ? { window } : {}), ...tsPart, at });
  }
  return out;
}

/** One `rate_limits` window (`primary` / `secondary`); null or junk is no window. */
/**
 * One window. `resets_at` is unix seconds; older codex wrote only
 * `resets_in_seconds`, counted from the record's own timestamp.
 */
function limitWindow(id: string, raw: unknown, tsMs: number | null): HistoryLimitWindow | null {
  const w = asObject(raw);
  if (!w || typeof w.used_percent !== 'number' || !Number.isFinite(w.used_percent)) return null;
  const minutes = finiteNumber(w.window_minutes);
  const inSeconds = finiteNumber(w.resets_in_seconds);
  const resets =
    finiteNumber(w.resets_at) ||
    (tsMs !== null && inSeconds > 0 ? Math.round(tsMs / 1000 + inSeconds) : 0);
  return {
    id,
    pct: Math.max(0, w.used_percent),
    ...(minutes > 0 ? { windowMinutes: minutes } : {}),
    ...(resets > 0 ? { resetsAt: new Date(resets * 1000).toISOString() } : {}),
  };
}

/**
 * `token_count.rate_limits`: the plan windows of the login the session runs
 * on (hub settings Phase 3b). A plan has the windows it has (Pro: weekly only,
 * `secondary: null`), so only the present ones are kept.
 */
function limitsRecords(p: JsonObject, tsPart: { ts?: string }, at: number): HistoryRecord[] {
  const rl = asObject(p.rate_limits);
  if (!rl) return [];
  const tsMs = tsPart.ts ? Date.parse(tsPart.ts) : NaN;
  const base = Number.isFinite(tsMs) ? tsMs : null;
  const windows = [
    limitWindow('primary', rl.primary, base),
    limitWindow('secondary', rl.secondary, base),
  ].filter((w): w is HistoryLimitWindow => w !== null);
  if (windows.length === 0) return [];
  const reached = nonEmptyString(rl.rate_limit_reached_type);
  const plan = nonEmptyString(rl.plan_type);
  return [
    {
      kind: 'limits',
      windows,
      ...(reached ? { reached } : {}),
      ...(plan ? { plan } : {}),
      ...tsPart,
      at,
    },
  ];
}

/** One `session_index.jsonl` row (copied by the row cursor): the session's name. */
function indexRecords(line: JsonObject, at: number): HistoryRecord[] {
  const row = asObject(line.row);
  const title =
    nonEmptyString(row?.thread_name) ?? nonEmptyString(row?.name) ?? nonEmptyString(row?.title);
  if (!title) return [];
  const ts = nonEmptyString(row?.updated_at);
  return [{ kind: 'meta', title, ...(ts ? { ts } : {}), at }];
}

/**
 * A turn that ended on a refused credential (measured 2026-11-28, codex-cli
 * 0.172.0, fake tokens): a ChatGPT login whose refresh failed ends
 * `task_complete` with `error.codex_error_info: "unauthorized"`; a bogus API
 * key with `{ http_connection_failed: { http_status_code: 401 } }`. The
 * message is never kept: it can quote part of the key.
 */
function codexRefused(p: JsonObject): boolean {
  const info = asObject(p.error)?.codex_error_info;
  if (info === 'unauthorized') return true;
  const failed = asObject(asObject(info)?.http_connection_failed);
  return failed?.http_status_code === 401;
}

/**
 * `codex_error_info` as a category (benchmark Phase 3): a string variant
 * (`server_overloaded`, `usage_limit_exceeded`, ...) or an object one carrying
 * an HTTP status (`http_connection_failed`, `response_stream_disconnected`,
 * ...). Null for failures that are not the model API (`sandbox_error`).
 */
export function codexErrorCategory(
  info: unknown,
): { category: ApiErrorCategory; status?: number } | null {
  if (typeof info === 'string') {
    switch (info) {
      case 'usage_limit_exceeded':
      case 'usage_limit_reached':
        return { category: 'plan-limit' };
      case 'server_overloaded':
        return { category: 'overloaded' };
      case 'internal_server_error':
        return { category: 'server-error' };
      case 'unauthorized':
        return { category: 'auth' };
      case 'bad_request':
      case 'context_window_exceeded':
        return { category: 'invalid-request' };
      case 'sandbox_error':
      case 'thread_rollback_failed':
        return null;
      default:
        return { category: 'unknown' };
    }
  }
  const o = asObject(info);
  if (!o) return null;
  const [variant, body] = Object.entries(o)[0] ?? [];
  if (!variant) return null;
  const raw = asObject(body)?.http_status_code;
  const status = typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
  const st = status !== undefined ? { status } : {};
  const byStatus = apiErrorCategoryOfStatus(status);
  if (byStatus) return { category: byStatus, ...st };
  if (variant.includes('connection') || variant.includes('disconnected')) {
    return { category: 'connection', ...st };
  }
  return { category: 'unknown', ...st };
}

function epochMs(ts: string | undefined): number | undefined {
  const t = ts ? Date.parse(ts) : NaN;
  return Number.isFinite(t) ? t : undefined;
}

/**
 * One response's throughput (benchmark Phase 3). The request goes out at the
 * turn's start or when the last tool output came back (or the previous
 * response ended), and the `token_usage_record` lands when it is done: tool
 * time stays out of the span. `task_complete.time_to_first_token_ms` belongs to
 * the turn's first response, so that one is kept until the turn ends.
 */
function responseThroughput(
  responseId: string,
  outputTokens: number,
  ts: string | undefined,
  at: number,
  state: ParseState,
): HistoryRecord[] {
  const endMs = epochMs(ts);
  const startMs = finiteNumber(state.reqStartMs) || undefined;
  if (endMs !== undefined) state.reqStartMs = endMs;
  if (copiedLine(ts, state) || outputTokens <= 0 || endMs === undefined) return [];
  if (startMs === undefined || endMs <= startMs) return [];
  const model = typeof state.model === 'string' ? state.model : undefined;
  const rec: HistoryRecord = {
    kind: 'throughput',
    turnId: responseId,
    ...(model ? { model } : {}),
    outputTokens,
    startMs,
    endMs,
    ...(ts ? { ts } : {}),
    at,
  };
  if (state.firstResponse === null) state.firstResponse = JSON.stringify(rec);
  return [rec];
}

/** `task_complete`: the first response's time to first token, and the error that ended the turn. */
function taskCompleteRecords(
  p: JsonObject,
  ts: string | undefined,
  at: number,
  state: ParseState,
): HistoryRecord[] {
  const out: HistoryRecord[] = [];
  const tsPart = ts ? { ts } : {};
  const model = typeof state.model === 'string' ? state.model : undefined;
  const modelPart = model ? { model } : {};
  const first = typeof state.firstResponse === 'string' ? state.firstResponse : null;
  delete state.firstResponse;
  if (copiedLine(ts, state)) return out;
  const ttft = finiteNumber(p.time_to_first_token_ms);
  if (first && ttft > 0) {
    // The same turn id again: the hub merges it into the stored row.
    out.push({ ...(JSON.parse(first) as HistoryRecord & { kind: 'throughput' }), ttftMs: ttft });
  }
  const err = codexErrorCategory(asObject(p.error)?.codex_error_info);
  if (err) out.push({ kind: 'api-error', ...err, fatal: true, ...modelPart, ...tsPart, at });
  return out;
}

/** A line older than its session's start: replayed from a parent by a fork. */
function copiedLine(ts: string | undefined, state: ParseState): boolean {
  const start = typeof state.startedAt === 'string' ? Date.parse(state.startedAt) : NaN;
  const t = ts ? Date.parse(ts) : NaN;
  return Number.isFinite(start) && Number.isFinite(t) && t < start;
}

/** Records for one rollout line at byte offset `at`. `state.model` tracks the turn's model. */
export function codexLineRecords(line: JsonObject, at: number, state: ParseState): HistoryRecord[] {
  const ts = nonEmptyString(line.timestamp);
  const p = asObject(line.payload);
  if (!p) return [];
  const tsPart = ts ? { ts } : {};
  switch (line.type) {
    case 'session_meta': {
      if (ts && typeof state.startedAt !== 'string') state.startedAt = ts;
      const cwd = nonEmptyString(p.cwd);
      return cwd ? [{ kind: 'meta', cwd, ...tsPart, at }] : [];
    }
    case 'turn_context': {
      const model = nonEmptyString(p.model);
      if (!model || model === state.model) return [];
      state.model = model;
      return [{ kind: 'meta', model, ...tsPart, at }];
    }
    case 'response_item': {
      if (p.type === 'message') {
        if (p.role === 'user') {
          const text = contentText(p.content, 'input_text').trim();
          if (!text || injected(text)) return [];
          return [{ kind: 'turn', role: 'user', text: clipText(text), ...tsPart, at }];
        }
        if (p.role === 'assistant') {
          const text = contentText(p.content, 'output_text').trim();
          if (!text) return [];
          const out: HistoryRecord[] = [
            { kind: 'turn', role: 'assistant', text: clipText(text), ...tsPart, at },
          ];
          // The progress notes codex writes between tool calls; the final
          // answer is not a working-on line.
          if (p.phase === 'commentary') {
            const line = activityLine(text);
            if (line) out.push({ kind: 'activity', text: line, ...tsPart, at });
          }
          return out;
        }
        return [];
      }
      if (typeof p.type === 'string' && p.type.endsWith('_output')) {
        // A tool result: the next request goes out after it.
        const t = epochMs(ts);
        if (t !== undefined) state.reqStartMs = t;
        return [];
      }
      if (typeof p.type === 'string' && p.type.endsWith('_call')) {
        const name = nonEmptyString(p.name) ?? p.type.slice(0, -'_call'.length);
        return [{ kind: 'tool', name, ...tsPart, at }];
      }
      return [];
    }
    case 'event_msg': {
      if (p.type === 'exec_command_begin') {
        const line = commandActivity(p);
        return line ? [{ kind: 'activity', text: line, ...tsPart, at }] : [];
      }
      if (p.type === 'token_count') {
        return [...tokenCountRecords(p, tsPart, at), ...limitsRecords(p, tsPart, at)];
      }
      if (p.type === 'task_started') {
        const t = epochMs(ts);
        if (t !== undefined) state.reqStartMs = t;
        state.firstResponse = null;
        return [];
      }
      if (p.type === 'stream_error') {
        // A retry codex went on from ("Reconnecting... 2/5").
        const err = codexErrorCategory(p.codex_error_info);
        if (!err || copiedLine(ts, state)) return [];
        const model = typeof state.model === 'string' ? state.model : undefined;
        return [
          { kind: 'api-error', ...err, fatal: false, ...(model ? { model } : {}), ...tsPart, at },
        ];
      }
      if (p.type === 'task_complete') {
        const out = taskCompleteRecords(p, ts, at, state);
        if (codexRefused(p) && !copiedLine(ts, state)) {
          out.unshift({ kind: 'auth', error: 'unauthorized', ...tsPart, at });
        }
        return out;
      }
      return [];
    }
    case 'token_usage_record': {
      const usage = asObject(p.usage);
      const messageId = nonEmptyString(p.response_id);
      if (!usage || !messageId) return [];
      // OpenAI counts cached input inside input_tokens; the projection keeps
      // them apart, as claude reports them.
      const cached = finiteNumber(usage.cached_input_tokens);
      const model = typeof state.model === 'string' ? state.model : undefined;
      return [
        ...responseThroughput(messageId, finiteNumber(usage.output_tokens), ts, at, state),
        {
          kind: 'usage',
          messageId,
          ...(model ? { model } : {}),
          inputTokens: Math.max(0, finiteNumber(usage.input_tokens) - cached),
          outputTokens: finiteNumber(usage.output_tokens),
          cacheReadTokens: cached,
          cacheWriteTokens: finiteNumber(usage.cache_write_input_tokens),
          ...tsPart,
          at,
        },
      ];
    }
    default:
      return [];
  }
}

export const codexHistoryModule: AgentHistoryModule = {
  id: 'codex',
  // 2: working-on line, `token_count` totals and context, session names.
  // 3: `token_count.rate_limits` as a `limits` record.
  // 4: `throughput` and `api-error` records (benchmark Phase 3).
  parserVersion: 4,
  // 4 only adds the perf records, kept for `perf.retentionDays`: a session
  // already at 3 is re-parsed only if it was active in that window.
  recentReparseFrom: 3,

  identify(head, path) {
    const index = INDEX_FILE.exec(path);
    if (index) return { sessionId: index[1]!, child: true };
    const m = ROLLOUT_ID.exec(path);
    let sessionId = m?.[1];
    let parent: string | undefined;
    for (const line of headJsonLines(head, 5)) {
      if (line.type !== 'session_meta') continue;
      const meta = asObject(line.payload);
      if (!meta) break;
      sessionId ??= nonEmptyString(meta.id);
      parent = parentOf(meta);
      break;
    }
    if (!sessionId) return null;
    return parent && parent !== sessionId ? { sessionId, parentSessionId: parent } : { sessionId };
  },

  parse: (chunk, state) =>
    INDEX_FILE.test(chunk.path)
      ? parseJsonlChunk(chunk, state, indexRecords)
      : parseJsonlChunk(chunk, state, codexLineRecords),
};
