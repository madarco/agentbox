import { describe, expect, it } from 'vitest';
import { opencodeHistoryModule } from '../src/history.js';

const SID = 'ses_0123456789abcdef';
const PATH = `agentbox-history/${SID}.jsonl`;
const L = (t: string, id: string, u: number, row: Record<string, unknown>): string =>
  `${JSON.stringify({ t, id, u, row })}\n`;
const d = (o: unknown): string => JSON.stringify(o);

const rows =
  L('session', SID, 1, {
    id: SID,
    title: 'New session',
    directory: '/workspace',
    parent_id: 'ses_parent0001',
  }) +
  L('message', 'msg_u', 2, {
    id: 'msg_u',
    session_id: SID,
    data: d({ role: 'user', time: { created: 1 } }),
  }) +
  L('message', 'msg_a', 3, {
    id: 'msg_a',
    session_id: SID,
    data: d({
      role: 'assistant',
      modelID: 'gpt-5.5',
      time: { created: 2 },
      tokens: { input: 5, output: 1 },
    }),
  }) +
  L('part', 'prt_1', 4, {
    id: 'prt_1',
    message_id: 'msg_u',
    session_id: SID,
    data: d({ type: 'text', text: 'say hi' }),
  }) +
  L('part', 'prt_2', 5, {
    id: 'prt_2',
    message_id: 'msg_a',
    session_id: SID,
    data: d({ type: 'tool', tool: 'bash' }),
  }) +
  L('part', 'prt_3', 6, {
    id: 'prt_3',
    message_id: 'msg_a',
    session_id: SID,
    data: d({ type: 'text', text: 'hi' }),
  }) +
  // The same part again (it changed) and the completed message: no duplicate turn, usage once.
  L('part', 'prt_3', 7, {
    id: 'prt_3',
    message_id: 'msg_a',
    session_id: SID,
    data: d({ type: 'text', text: 'hi' }),
  }) +
  L('message', 'msg_a', 8, {
    id: 'msg_a',
    session_id: SID,
    data: d({
      role: 'assistant',
      modelID: 'gpt-5.5',
      time: { created: 2, completed: 1764000000000 },
      tokens: { input: 50, output: 4, reasoning: 2, cache: { read: 30, write: 0 } },
    }),
  }) +
  L('session', SID, 9, { id: SID, title: 'Greeting', directory: '/workspace' });

describe('opencode history module', () => {
  it('identifies by the file stem, parent from the session row', () => {
    expect(opencodeHistoryModule.identify(Buffer.from(rows), PATH)).toEqual({
      sessionId: SID,
      parentSessionId: 'ses_parent0001',
    });
  });

  it('projects each part once, usage once completed, and title changes', () => {
    const { records, state } = opencodeHistoryModule.parse(
      { path: PATH, offset: 0, bytes: Buffer.from(rows) },
      {},
    );
    expect(
      records.map((r) =>
        r.kind === 'turn' ? `${r.role}:${r.text}` : r.kind === 'tool' ? `tool:${r.name}` : r.kind,
      ),
    ).toEqual([
      'meta',
      'meta',
      'user:say hi',
      'tool:bash',
      'activity',
      'assistant:hi',
      'throughput',
      'usage',
      'meta',
    ]);
    expect(records.find((r) => r.kind === 'usage')).toMatchObject({
      messageId: 'msg_a',
      inputTokens: 50,
      outputTokens: 6,
      cacheReadTokens: 30,
    });
    // Replaying the completed message in a later chunk adds nothing.
    const again = opencodeHistoryModule.parse(
      { path: PATH, offset: 9999, bytes: Buffer.from(rows.split('\n')[7]! + '\n') },
      state,
    );
    expect(again.records).toEqual([]);
  });
});

describe('opencode refused credential (measured 2026-11-28, opencode 1.19.6)', () => {
  const refused = (statusCode: number): string =>
    L('message', 'msg_err', 3, {
      id: 'msg_err',
      data: d({
        role: 'assistant',
        modelID: 'claude-haiku-4-5',
        time: { created: 1795860108618, completed: 1795860109497 },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        error: { name: 'APIError', data: { message: 'invalid x-api-key', statusCode } },
      }),
    });
  const parse = (bytes: string, state = {}) =>
    opencodeHistoryModule.parse({ path: PATH, offset: 0, bytes: Buffer.from(bytes) }, state);
  const auths = (bytes: string) => parse(bytes).records.filter((r) => r.kind === 'auth');

  it('emits one auth record for a 401 APIError message, once', () => {
    const first = parse(refused(401));
    expect(first.records.filter((r) => r.kind === 'auth')).toEqual([
      { kind: 'auth', error: 'unauthorized', ts: new Date(1795860109497).toISOString(), at: 0 },
    ]);
    // The row cursor copies a changed row again: no second record.
    const again = parse(refused(401), first.state);
    expect(again.records.filter((r) => r.kind === 'auth')).toEqual([]);
  });

  it('ignores another status', () => {
    expect(auths(refused(500))).toEqual([]);
  });

  it('emits throughput for a completed message and API errors by category, never the text', () => {
    const msg = (id: string, data: Record<string, unknown>): string =>
      L('message', id, 1, { id, session_id: SID, data: d({ role: 'assistant', ...data }) });
    const bytes =
      msg('m1', {
        modelID: 'claude-opus-5-5',
        time: { created: 1764000000000, completed: 1764000010000 },
        tokens: { input: 5, output: 900, reasoning: 100 },
      }) +
      msg('m2', {
        modelID: 'claude-opus-5-5',
        time: { created: 1764000020000, completed: 1764000021000 },
        error: { name: 'APIError', data: { statusCode: 529, message: 'Overloaded' } },
      }) +
      msg('m3', {
        time: { created: 1764000030000, completed: 1764000031000 },
        error: { name: 'MessageAbortedError', data: {} },
      }) +
      L('part', 'p1', 1, {
        id: 'p1',
        message_id: 'm2',
        session_id: SID,
        data: d({
          type: 'retry',
          attempt: 1,
          error: { name: 'APIError', data: { statusCode: 429, message: 'rate limited' } },
          time: { created: 1764000019000 },
        }),
      });
    const out = opencodeHistoryModule
      .parse({ path: PATH, offset: 0, bytes: Buffer.from(bytes) }, {})
      .records.filter((r) => r.kind === 'throughput' || r.kind === 'api-error');
    expect(out).toEqual([
      expect.objectContaining({
        kind: 'throughput',
        turnId: 'm1',
        model: 'claude-opus-5-5',
        outputTokens: 1000,
        startMs: 1764000000000,
        endMs: 1764000010000,
      }),
      expect.objectContaining({
        kind: 'api-error',
        category: 'overloaded',
        status: 529,
        fatal: true,
      }),
      expect.objectContaining({
        kind: 'api-error',
        category: 'rate-limit',
        status: 429,
        fatal: false,
      }),
    ]);
    expect(JSON.stringify(out)).not.toContain('Overloaded');
  });
});
