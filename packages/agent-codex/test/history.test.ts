import { describe, expect, it } from 'vitest';
import { codexHistoryModule } from '../src/history.js';

const SID = '019a0000-1111-7222-8333-444444444444';
const PATH = `sessions/2026/11/23/rollout-2026-11-23T10-00-00-${SID}.jsonl`;
const L = (o: unknown): string => `${JSON.stringify(o)}\n`;

const rollout =
  L({
    timestamp: '2026-11-23T10:00:00Z',
    type: 'session_meta',
    payload: { id: SID, session_id: SID, cwd: '/workspace', source: 'cli' },
  }) +
  L({ timestamp: 't1', type: 'turn_context', payload: { cwd: '/workspace', model: 'gpt-5.5' } }) +
  L({
    timestamp: 't2',
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }],
    },
  }) +
  L({
    timestamp: 't3',
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'say hi' }] },
  }) +
  L({ timestamp: 't3', type: 'event_msg', payload: { type: 'user_message', message: 'say hi' } }) +
  L({
    timestamp: 't4',
    type: 'response_item',
    payload: { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'c1' },
  }) +
  L({
    timestamp: 't5',
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] },
  }) +
  L({
    timestamp: 't6',
    type: 'token_usage_record',
    payload: {
      response_id: 'resp_1',
      usage: {
        input_tokens: 100,
        cached_input_tokens: 60,
        output_tokens: 5,
        cache_write_input_tokens: 0,
      },
    },
  });

describe('codex history module', () => {
  it('identifies by the rollout name and reads lineage from session_meta', () => {
    expect(codexHistoryModule.identify(Buffer.from(rollout), PATH)).toEqual({ sessionId: SID });
    const child = L({
      type: 'session_meta',
      payload: {
        id: SID,
        source: { subagent: { thread_spawn: { parent_thread_id: 'parent-thread-0001' } } },
      },
    });
    expect(codexHistoryModule.identify(Buffer.from(child), PATH)).toEqual({
      sessionId: SID,
      parentSessionId: 'parent-thread-0001',
    });
    // A head too big for the first frame still identifies by name.
    expect(codexHistoryModule.identify(Buffer.from('{"type":"session_me'), PATH)).toEqual({
      sessionId: SID,
    });
  });

  it('projects prompts, replies, tools and usage, skipping injected context and event copies', () => {
    const { records } = codexHistoryModule.parse(
      { path: PATH, offset: 0, bytes: Buffer.from(rollout) },
      {},
    );
    const turns = records.filter((r) => r.kind === 'turn');
    expect(turns.map((t) => (t.kind === 'turn' ? `${t.role}:${t.text}` : ''))).toEqual([
      'user:say hi',
      'assistant:hi',
    ]);
    expect(
      records.filter((r) => r.kind === 'tool').map((r) => (r.kind === 'tool' ? r.name : '')),
    ).toEqual(['shell']);
    expect(records.find((r) => r.kind === 'usage')).toMatchObject({
      messageId: 'resp_1',
      model: 'gpt-5.5',
      inputTokens: 40,
      cacheReadTokens: 60,
      outputTokens: 5,
    });
  });

  it('gives the same records whatever the chunking', () => {
    const whole = codexHistoryModule.parse(
      { path: PATH, offset: 0, bytes: Buffer.from(rollout) },
      {},
    );
    const buf = Buffer.from(rollout);
    let state = {};
    const parts = [];
    for (let i = 0; i < buf.length; i += 37) {
      const r = codexHistoryModule.parse(
        { path: PATH, offset: i, bytes: buf.subarray(i, i + 37) },
        state,
      );
      state = r.state;
      parts.push(...r.records);
    }
    expect(parts).toEqual(whole.records);
  });
});

describe('codex refused credential (measured 2026-11-28, codex-cli 0.172.0)', () => {
  const meta = L({
    timestamp: '2026-11-28T10:00:27.000Z',
    type: 'session_meta',
    payload: { id: SID, cwd: '/workspace' },
  });
  const complete = (ts: string, info: unknown): string =>
    L({
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        last_agent_message: null,
        error: { message: 'Your access token could not be refreshed.', codex_error_info: info },
      },
    });
  const auths = (bytes: string) =>
    codexHistoryModule
      .parse({ path: PATH, offset: 0, bytes: Buffer.from(bytes) }, {})
      .records.filter((r) => r.kind === 'auth');

  it('emits an auth record for a dead login and for a refused API key, never the message', () => {
    expect(auths(meta + complete('2026-11-28T10:00:28.488Z', 'unauthorized'))).toEqual([
      { kind: 'auth', error: 'unauthorized', ts: '2026-11-28T10:00:28.488Z', at: meta.length },
    ]);
    expect(
      auths(
        meta +
          complete('2026-11-28T10:01:05.511Z', {
            http_connection_failed: { http_status_code: 401 },
          }),
      ),
    ).toHaveLength(1);
  });

  it('ignores other failures and a refusal replayed from before the session (fork)', () => {
    expect(
      auths(
        meta +
          complete('2026-11-28T10:00:28.000Z', {
            http_connection_failed: { http_status_code: 500 },
          }),
      ),
    ).toEqual([]);
    expect(auths(meta + complete('2026-11-27T09:00:00.000Z', 'unauthorized'))).toEqual([]);
  });
});

describe('codex throughput and API errors (benchmark Phase 3)', () => {
  const ev = (timestamp: string, payload: Record<string, unknown>, type = 'event_msg'): string =>
    `${JSON.stringify({ timestamp, type, payload })}\n`;
  const meta = ev('2026-11-28T10:00:00.000Z', { id: SID, cwd: '/workspace' }, 'session_meta');
  const ctx = ev('2026-11-28T10:00:00.500Z', { model: 'gpt-6-astra' }, 'turn_context');
  const usage = (ts: string, id: string, out: number): string =>
    ev(
      ts,
      { response_id: id, usage: { input_tokens: 10, output_tokens: out } },
      'token_usage_record',
    );
  const pick = (bytes: string) =>
    codexHistoryModule
      .parse({ path: PATH, offset: 0, bytes: Buffer.from(bytes) }, {})
      .records.filter((r) => r.kind === 'throughput' || r.kind === 'api-error');

  it('times each response from the turn start or the last tool output, TTFT on the first', () => {
    const out = pick(
      meta +
        ctx +
        ev('2026-11-28T10:00:01.000Z', { type: 'task_started', turn_id: 't1' }) +
        usage('2026-11-28T10:00:05.000Z', 'r1', 300) +
        ev('2026-11-28T10:00:05.100Z', { type: 'function_call', name: 'exec' }, 'response_item') +
        // The tool ran for 10 s: not generation.
        ev(
          '2026-11-28T10:00:15.000Z',
          { type: 'function_call_output', output: 'x' },
          'response_item',
        ) +
        usage('2026-11-28T10:00:20.000Z', 'r2', 140) +
        ev('2026-11-28T10:00:21.000Z', {
          type: 'task_complete',
          turn_id: 't1',
          duration_ms: 20_000,
          time_to_first_token_ms: 2_800,
        }),
    );
    const at = (iso: string): number => Date.parse(iso);
    expect(out).toEqual([
      expect.objectContaining({
        kind: 'throughput',
        turnId: 'r1',
        model: 'gpt-6-astra',
        outputTokens: 300,
        startMs: at('2026-11-28T10:00:01.000Z'),
        endMs: at('2026-11-28T10:00:05.000Z'),
      }),
      expect.objectContaining({
        turnId: 'r2',
        outputTokens: 140,
        startMs: at('2026-11-28T10:00:15.000Z'),
        endMs: at('2026-11-28T10:00:20.000Z'),
      }),
      expect.objectContaining({ turnId: 'r1', outputTokens: 300, ttftMs: 2_800 }),
    ]);
    expect(out[0]).not.toHaveProperty('ttftMs');
  });

  it('classifies codex_error_info: overloaded, plan limit, and a stream retry by status', () => {
    const out = pick(
      meta +
        ctx +
        ev('2026-11-28T10:00:01.000Z', { type: 'task_started' }) +
        ev('2026-11-28T10:00:02.000Z', {
          type: 'stream_error',
          message: 'Reconnecting... 1/5',
          codex_error_info: { response_stream_disconnected: { http_status_code: 502 } },
        }) +
        ev('2026-11-28T10:00:03.000Z', {
          type: 'task_complete',
          error: { message: 'busy', codex_error_info: 'server_overloaded' },
        }) +
        ev('2026-11-28T10:00:04.000Z', { type: 'task_started' }) +
        ev('2026-11-28T10:00:05.000Z', {
          type: 'task_complete',
          error: { message: 'limit', codex_error_info: 'usage_limit_exceeded' },
        }),
    );
    expect(out).toEqual([
      expect.objectContaining({
        kind: 'api-error',
        category: 'server-error',
        status: 502,
        fatal: false,
      }),
      expect.objectContaining({
        kind: 'api-error',
        category: 'overloaded',
        fatal: true,
        model: 'gpt-6-astra',
      }),
      expect.objectContaining({ kind: 'api-error', category: 'plan-limit', fatal: true }),
    ]);
  });
});
