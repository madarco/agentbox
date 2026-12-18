/**
 * Antigravity's session-history parser (docs/plans/antigravity-agent-plan.md,
 * Phase 0 item 7, rechecked on 1.6.0).
 *
 * A session is `antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl`:
 * one line per step, `{step_index, type, source, status, created_at, ...}`.
 * The id is the dir name; no line carries it. Types seen:
 *   - `USER_INPUT` (`content`): the prompt, wrapped by agy in `<USER_REQUEST>`
 *     and followed by blocks it adds (`<ADDITIONAL_METADATA>`, the local time;
 *     `<USER_SETTINGS_CHANGE>`).
 *   - `PLANNER_RESPONSE` (`model`, `input_tokens`, `cache_read_tokens`,
 *     `output_tokens`, then `content` and/or `tool_calls: [{name, args}]`, args
 *     values JSON-encoded strings). `input_tokens` excludes the cached part.
 *   - `ERROR_MESSAGE` (`error`, sometimes `error_code`): an API error. A
 *     retried one says `(attempt N)`, and so does the last attempt before agy
 *     gives up (measured, 1.6.0: attempts 1-8, then the turn ends with no
 *     `PLANNER_RESPONSE`). A non-retryable error (a bad API key's 400) writes
 *     no line at all.
 *   - `GENERIC` (tool output), `SYSTEM_MESSAGE`: not projected.
 *
 * Beside it, `.system_generated/agentbox-title.jsonl` (AgentBox's, not agy's):
 * `{type: 'AGENTBOX_TITLE', title, created_at}` per generated title, which the
 * `title` command sees and the transcript never carries.
 */
import {
  activityLine,
  asObject,
  classifyApiError,
  clipText,
  finiteNumber,
  nonEmptyString,
  parseJsonlChunk,
  toolActivity,
  type AgentHistoryModule,
  type HistoryRecord,
  type JsonObject,
  type ParseState,
} from '@agentbox/core';

const OPEN = '<USER_REQUEST>';
const CLOSE = '</USER_REQUEST>';
/** Only agy's own blocks (`<ADDITIONAL_METADATA>`, `<USER_SETTINGS_CHANGE>`, any `<UPPER_CASE>` one), then the end. */
const AGY_BLOCKS = /^(?:\s*<([A-Z][A-Z_]*)>[\s\S]*?<\/\1>)*\s*$/;

/**
 * What the user typed. agy's layout is its own blocks, `<USER_REQUEST>`, the
 * prompt, `</USER_REQUEST>`, then its own blocks again. The body starts at the
 * first `<USER_REQUEST>` that only agy's blocks precede and runs to the LAST
 * `</USER_REQUEST>` that only agy's blocks follow, so a prompt that itself
 * contains the tags keeps them; content not in that layout is kept whole.
 */
export function userPromptText(content: unknown): string {
  if (typeof content !== 'string') return '';
  let open = -1;
  for (let i = content.indexOf(OPEN); i !== -1; i = content.indexOf(OPEN, i + 1)) {
    if (AGY_BLOCKS.test(content.slice(0, i))) {
      open = i;
      break;
    }
  }
  if (open === -1) return content.trim();
  const bodyStart = open + OPEN.length;
  for (
    let end = content.lastIndexOf(CLOSE);
    end >= bodyStart;
    end = content.lastIndexOf(CLOSE, end - 1)
  ) {
    if (AGY_BLOCKS.test(content.slice(end + CLOSE.length)))
      return content.slice(bodyStart, end).trim();
    if (end === 0) break;
  }
  return content.trim();
}

const SESSION_IN_PATH =
  /(?:^|\/)brain\/([^/]+)\/\.system_generated\/(?:logs\/transcript\.jsonl|agentbox-title\.jsonl)$/;

/** An args value is JSON-encoded (`"\"ls -la\""`); a non-JSON one is kept as is. */
function decodeArg(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return v;
  }
}

/** agy's argument names, in the keys `toolActivity` reads. */
function activityInput(args: JsonObject | undefined): Record<string, unknown> {
  if (!args) return {};
  const command = decodeArg(args.CommandLine);
  if (typeof command === 'string') return { command };
  const file = decodeArg(args.TargetFile ?? args.AbsolutePath ?? args.FilePath);
  if (typeof file === 'string') return { file_path: file };
  const summary = decodeArg(args.toolSummary);
  return typeof summary === 'string' ? { description: summary } : {};
}

type ApiErrorRecord = Extract<HistoryRecord, { kind: 'api-error' }>;

/** The turn's last retried error, while no response has followed it (kept across chunks). */
const RETRIED_ERROR = 'agyRetriedError';

function takeRetriedError(state: ParseState): ApiErrorRecord | null {
  const r = state[RETRIED_ERROR] as ApiErrorRecord | undefined;
  delete state[RETRIED_ERROR];
  return r?.kind === 'api-error' ? r : null;
}

function httpStatus(line: JsonObject, text: string | undefined): number | undefined {
  const code = finiteNumber(line.error_code);
  if (code >= 100 && code < 600) return code;
  const m = text ? /\bHTTP (\d{3})\b/.exec(text) : null;
  return m ? Number(m[1]) : undefined;
}

/** Records for one transcript line at byte offset `at`. */
export function antigravityLineRecords(
  line: JsonObject,
  at: number,
  state: ParseState,
): HistoryRecord[] {
  const ts = nonEmptyString(line.created_at);
  const tsPart = ts ? { ts } : {};
  const model = nonEmptyString(line.model);
  if (line.type === 'USER_INPUT') {
    // The previous turn's retried error with no response after it was the
    // attempt agy gave up on: sent again as fatal, at the same offset, so the
    // hub's row for it (keyed by file and offset) is replaced.
    const gaveUp = takeRetriedError(state);
    const t = userPromptText(line.content);
    return [
      ...(gaveUp ? [{ ...gaveUp, fatal: true }] : []),
      ...(t
        ? [{ kind: 'turn' as const, role: 'user' as const, text: clipText(t), ...tsPart, at }]
        : []),
    ];
  }
  // The sidecar the `title` command writes: agy's generated title, newest last.
  if (line.type === 'AGENTBOX_TITLE') {
    const title = nonEmptyString(line.title);
    return title ? [{ kind: 'meta', title: clipText(title), ...tsPart, at }] : [];
  }
  if (line.type === 'ERROR_MESSAGE') {
    // The message is read to classify only, never kept.
    const text = typeof line.error === 'string' ? line.error : undefined;
    const status = httpStatus(line, text);
    const record: ApiErrorRecord = {
      kind: 'api-error',
      category: classifyApiError({
        ...(status !== undefined ? { status } : {}),
        ...(text ? { text } : {}),
      }),
      ...(status !== undefined ? { status } : {}),
      fatal: !(text && /\(attempt \d+\)/.test(text)),
      ...(typeof state.model === 'string' ? { model: state.model } : {}),
      ...tsPart,
      at,
    };
    if (record.fatal) delete state[RETRIED_ERROR];
    else state[RETRIED_ERROR] = record;
    return [record];
  }
  if (line.type !== 'PLANNER_RESPONSE') return [];
  // A response after a retried error: the retry worked.
  delete state[RETRIED_ERROR];
  const out: HistoryRecord[] = [];
  if (model && model !== state.model) {
    state.model = model;
    out.push({ kind: 'meta', model, ...tsPart, at });
  }
  // `step_index` keeps counting across `-r` (measured), so it is unique per
  // session; without one, the line's byte offset is.
  const step = typeof line.step_index === 'number' ? `step-${line.step_index}` : `at-${at}`;
  out.push({
    kind: 'usage',
    messageId: step,
    ...(model ? { model } : {}),
    inputTokens: finiteNumber(line.input_tokens),
    outputTokens: finiteNumber(line.output_tokens),
    cacheReadTokens: finiteNumber(line.cache_read_tokens),
    cacheWriteTokens: 0,
    ...tsPart,
    at,
  });
  const t = typeof line.content === 'string' ? line.content.trim() : '';
  if (t) out.push({ kind: 'turn', role: 'assistant', text: clipText(t), ...tsPart, at });
  let activity = t ? activityLine(t) : '';
  if (Array.isArray(line.tool_calls)) {
    for (const c of line.tool_calls) {
      const call = asObject(c);
      const name = nonEmptyString(call?.name);
      if (!name) continue;
      out.push({ kind: 'tool', name, ...tsPart, at });
      activity = toolActivity(name, activityInput(asObject(call?.args)));
    }
  }
  if (activity) out.push({ kind: 'activity', text: activity, ...tsPart, at });
  return out;
}

export const antigravityHistoryModule: AgentHistoryModule = {
  id: 'antigravity',
  // 2: the attempt agy gave up on is fatal (perf rows only).
  parserVersion: 2,
  recentReparseFrom: 1,

  identify(_head, path) {
    const id = SESSION_IN_PATH.exec(path)?.[1];
    return id ? { sessionId: id } : null;
  },

  parse: (chunk, state) => parseJsonlChunk(chunk, state, antigravityLineRecords),
};
