import { describe, expect, it } from 'vitest';
import { isInjectedPrompt } from '@agentbox/core';
import { claudeHistoryModule as m, claudeLineRecords } from '../src/history.js';

const S = 'aaaaaaaa-1111-2222-3333-444444444444';
const P = 'bbbbbbbb-1111-2222-3333-444444444444';
const enc = (lines: object[]): Buffer =>
  Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

describe('claude identify', () => {
  it('takes the session id from the file stem', () => {
    expect(
      m.identify(enc([{ type: 'user', sessionId: S }]), `projects/-workspace/${S}.jsonl`),
    ).toEqual({
      sessionId: S,
    });
  });

  it('names a foreign head id as the parent, never as the session', () => {
    const head = enc([
      { type: 'user', sessionId: P },
      { type: 'user', sessionId: S },
    ]);
    expect(m.identify(head, `projects/-workspace/${S}.jsonl`)).toEqual({
      sessionId: S,
      parentSessionId: P,
    });
  });

  it('records /branch lineage from forkedFrom', () => {
    const head = enc([
      { type: 'user', sessionId: S, forkedFrom: { sessionId: P, messageUuid: 'x' } },
    ]);
    expect(m.identify(head, `projects/-workspace/${S}.jsonl`)?.parentSessionId).toBe(P);
  });

  it('makes a subagent file a child of its parent session', () => {
    const head = enc([{ type: 'user', sessionId: S, isSidechain: true }]);
    expect(m.identify(head, `projects/-workspace/${S}/subagents/agent-abc.jsonl`)).toEqual({
      sessionId: S,
      child: true,
    });
  });
});

describe('claude parse', () => {
  const lines = [
    { type: 'user', timestamp: 't1', message: { role: 'user', content: 'hello there' } },
    {
      type: 'assistant',
      timestamp: 't2',
      message: {
        id: 'msg_1',
        model: 'claude-x',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'tool_use', name: 'Bash', input: {} },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 2,
        },
      },
    },
    { type: 'custom-title', customTitle: 'My session' },
    { type: 'user', isMeta: true, message: { content: 'meta' } },
  ];

  it('emits turns, tools, usage and meta with source offsets', () => {
    const bytes = enc(lines);
    const r = m.parse({ path: 'x.jsonl', offset: 100, bytes }, {});
    expect(r.state.partial).toBeUndefined();
    expect(r.records.map((x) => x.kind)).toEqual([
      'turn',
      'turn',
      'tool',
      'activity',
      'usage',
      'context',
      'meta',
    ]);
    expect(r.records[0]).toMatchObject({ role: 'user', text: 'hello there', at: 100 });
    const second = JSON.stringify(lines[0]).length + 1 + 100;
    expect(r.records[1]).toMatchObject({ role: 'assistant', text: 'hi', at: second });
    expect(r.records[3]).toMatchObject({ kind: 'activity', text: 'Bash' });
    expect(r.records[4]).toMatchObject({
      messageId: 'msg_1',
      inputTokens: 10,
      cacheWriteTokens: 2,
    });
    expect(r.records[5]).toMatchObject({ kind: 'context', tokens: 15 });
    expect(r.records[6]).toMatchObject({ title: 'My session' });
  });

  it('drops usage copied from another session (/branch, desktop continuation)', () => {
    const msg = (id: string) => ({
      id,
      content: [],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    const usageIds = (path: string, ls: object[]) =>
      m
        .parse({ path, offset: 0, bytes: enc(ls) }, {})
        .records.flatMap((r) => (r.kind === 'usage' ? [r.messageId] : []));
    expect(
      usageIds('projects/-w/new.jsonl', [
        {
          type: 'assistant',
          sessionId: 'new',
          forkedFrom: { sessionId: 'old' },
          message: msg('a'),
        },
        { type: 'assistant', sessionId: 'old', message: msg('b') },
        { type: 'assistant', sessionId: 'new', message: msg('c') },
        { type: 'assistant', message: msg('d') },
        // A forkedFrom naming the file's own session is not a copy.
        {
          type: 'assistant',
          sessionId: 'new',
          forkedFrom: { sessionId: 'new' },
          message: msg('e'),
        },
      ]),
    ).toEqual(['c', 'd', 'e']);
    // A subagent's lines carry its parent's id: they are its own.
    expect(
      usageIds('projects/-w/par/subagents/agent-1.jsonl', [
        { type: 'assistant', sessionId: 'par', isSidechain: true, message: msg('s') },
      ]),
    ).toEqual(['s']);
  });

  it('carries a split line to the next chunk with the right offset', () => {
    const bytes = enc(lines.slice(0, 2));
    const cut = 30;
    const a = m.parse({ path: 'x', offset: 0, bytes: bytes.subarray(0, cut) }, {});
    expect(a.records).toHaveLength(0);
    const b = m.parse({ path: 'x', offset: cut, bytes: bytes.subarray(cut) }, a.state);
    expect(b.records[0]).toMatchObject({ kind: 'turn', at: 0 });
    expect(b.state.partial).toBeUndefined();
  });
});

describe('claude automated prompts (usage busy spans)', () => {
  const userLine = (extra: Record<string, unknown>, content: string): Record<string, unknown> => ({
    type: 'user',
    timestamp: '2026-11-27T07:50:00Z',
    message: { role: 'user', content },
    ...extra,
  });
  const autoOf = (line: Record<string, unknown>): unknown =>
    (claudeLineRecords(line, 0)[0] as { auto?: boolean }).auto;

  it('an injection by its text wins over a human origin', () => {
    expect(autoOf(userLine({ origin: { kind: 'human' } }, '<task-notification>x'))).toBe(true);
    expect(
      autoOf(userLine({ origin: { kind: 'human' }, promptSource: 'sdk' }, '<wake reason="cron">')),
    ).toBe(true);
  });

  it('a compact summary and an interrupt marker are not prompts', () => {
    expect(
      claudeLineRecords(userLine({ isCompactSummary: true }, 'This session is being continued'), 0),
    ).toEqual([]);
    expect(claudeLineRecords(userLine({}, '[Request interrupted by user]'), 0)).toEqual([]);
    expect(
      claudeLineRecords(userLine({}, '[Request interrupted by user for tool use]'), 0),
    ).toEqual([]);
  });

  it('reads origin.kind first', () => {
    expect(autoOf(userLine({ origin: { kind: 'human' } }, 'fix the parser'))).toBe(false);
    expect(autoOf(userLine({ origin: { kind: 'task-notification' } }, 'done'))).toBe(true);
  });

  it('a typed prompt is human whatever its origin kind', () => {
    expect(
      autoOf(userLine({ origin: { kind: 'queued' }, promptSource: 'typed' }, 'and this')),
    ).toBe(false);
  });

  it('an image-only prompt starts a turn; a tool result is a result row', () => {
    const img = {
      type: 'user',
      timestamp: 't',
      message: { role: 'user', content: [{ type: 'image', source: {} }] },
    };
    expect(claudeLineRecords(img, 0)).toMatchObject([{ kind: 'turn', role: 'user', auto: false }]);
    const res = {
      type: 'user',
      timestamp: 't',
      message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] },
    };
    expect(claudeLineRecords(res, 0)).toEqual([{ kind: 'result', ts: 't', at: 0 }]);
    // Text riding on a tool result is attached context, not a prompt.
    const both = {
      type: 'user',
      timestamp: 't',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', content: 'a' },
          { type: 'tool_result', content: 'b' },
          { type: 'text', text: '<system-reminder>x</system-reminder>' },
        ],
      },
    };
    expect(claudeLineRecords(both, 0).map((r) => r.kind)).toEqual(['result', 'result']);
  });

  it('then promptSource', () => {
    expect(autoOf(userLine({ promptSource: 'system' }, 'done'))).toBe(true);
    expect(autoOf(userLine({ promptSource: 'typed' }, 'done'))).toBe(false);
  });

  it('then the text, for older transcripts', () => {
    expect(autoOf(userLine({}, '<task-notification>\n<task-id>b</task-id>'))).toBe(true);
    expect(
      autoOf(
        userLine({}, '<system-reminder>a</system-reminder>\n<system-reminder>b</system-reminder>'),
      ),
    ).toBe(true);
    expect(autoOf(userLine({}, 'fix it\n<system-reminder>a</system-reminder>'))).toBe(false);
    expect(autoOf(userLine({}, 'fix the <task-notification> parser'))).toBe(false);
    // Clipped mid-block, as stored text is.
    expect(isInjectedPrompt('<system-reminder>a</system-reminder><system-reminder>very lo…')).toBe(
      true,
    );
  });
});

describe('claude refused credential (credentials-tui Phase 1)', () => {
  // The line claude 2.1.326 writes for a dead login, setup token or API key
  // (measured with bogus tokens; docs/credentials-tui-plan.md).
  const refused = {
    type: 'assistant',
    error: 'authentication_failed',
    isApiErrorMessage: true,
    timestamp: '2026-11-26T15:58:36.000Z',
    sessionId: S,
    message: {
      id: 'b4d5049b',
      model: '<synthetic>',
      role: 'assistant',
      usage: { input_tokens: 0, output_tokens: 0 },
      content: [
        {
          type: 'text',
          text: 'Failed to authenticate: OAuth session expired and could not be refreshed',
        },
      ],
    },
  };

  it('emits an auth record next to the turn', () => {
    const { records } = m.parse(
      { bytes: enc([refused]), offset: 0, path: `${S}.jsonl` } as never,
      {},
    );
    expect(records.filter((r) => r.kind === 'auth')).toEqual([
      { kind: 'auth', error: 'authentication_failed', ts: '2026-11-26T15:58:36.000Z', at: 0 },
    ]);
  });

  it("no auth record for another session's refusal copied in (/branch, fork)", () => {
    const { records } = m.parse(
      {
        bytes: enc([
          { ...refused, sessionId: 'old' },
          { ...refused, forkedFrom: { sessionId: 'old' } },
        ]),
        offset: 0,
        path: `${S}.jsonl`,
      } as never,
      {},
    );
    expect(records.some((r) => r.kind === 'auth')).toBe(false);
  });

  it('no auth record for another API error or a normal reply', () => {
    const other = { ...refused, error: 'rate_limit' };
    const normal = { ...refused, error: undefined, isApiErrorMessage: undefined };
    const { records } = m.parse(
      { bytes: enc([other, normal]), offset: 0, path: `${S}.jsonl` } as never,
      {},
    );
    expect(records.some((r) => r.kind === 'auth')).toBe(false);
  });
});

describe('claude throughput and API errors (benchmark Phase 3)', () => {
  const path = `projects/-workspace/${S}.jsonl`;
  const asst = (
    ts: string,
    extra: Record<string, unknown>,
    out: number,
    model = 'claude-opus-5-5',
  ) => ({
    type: 'assistant',
    sessionId: S,
    timestamp: ts,
    requestRef: 'req-1',
    message: {
      id: 'msg_1',
      model,
      content: [{ type: 'text', text: 'x' }],
      usage: { input_tokens: 3, output_tokens: out },
    },
    ...extra,
  });
  const parse = (lines: object[], state = {}) =>
    m.parse({ path, offset: 0, bytes: enc(lines) }, state);
  const pick = (lines: object[]) =>
    parse(lines).records.filter((r) => r.kind === 'throughput' || r.kind === 'api-error');

  it('one record per content-block line, keyed by (message.id, requestRef), started at its api-request', () => {
    const out = pick([
      { type: 'api-request', id: 'req-1', sessionId: S, timestamp: '2026-11-28T10:00:00.000Z' },
      // An older claude counts only the first block on its first line.
      asst('2026-11-28T10:00:02.000Z', {}, 7),
      asst('2026-11-28T10:00:10.000Z', {}, 800),
    ]);
    expect(out).toEqual([
      expect.objectContaining({
        kind: 'throughput',
        turnId: 'msg_1:req-1',
        outputTokens: 7,
        startMs: Date.parse('2026-11-28T10:00:00.000Z'),
        endMs: Date.parse('2026-11-28T10:00:02.000Z'),
      }),
      expect.objectContaining({
        turnId: 'msg_1:req-1',
        outputTokens: 800,
        endMs: Date.parse('2026-11-28T10:00:10.000Z'),
      }),
    ]);
  });

  it('carries the api-request time across chunks, and falls back to the previous user line', () => {
    const first = parse([
      { type: 'api-request', id: 'req-1', sessionId: S, timestamp: '2026-11-28T10:00:00.000Z' },
    ]);
    const second = m.parse(
      { path, offset: 100, bytes: enc([asst('2026-11-28T10:00:05.000Z', {}, 500)]) },
      first.state,
    );
    expect(second.records.find((r) => r.kind === 'throughput')).toMatchObject({
      startMs: Date.parse('2026-11-28T10:00:00.000Z'),
    });
    const fallback = pick([
      {
        type: 'user',
        sessionId: S,
        timestamp: '2026-11-28T10:00:01.000Z',
        message: { content: 'hi' },
      },
      asst('2026-11-28T10:00:05.000Z', { requestRef: undefined }, 500),
    ]);
    expect(fallback[0]).toMatchObject({
      turnId: 'msg_1:',
      startMs: Date.parse('2026-11-28T10:00:01.000Z'),
    });
  });

  it('skips <synthetic> and copied lines', () => {
    expect(
      pick([
        {
          type: 'user',
          sessionId: S,
          timestamp: '2026-11-28T10:00:01.000Z',
          message: { content: 'hi' },
        },
        asst('2026-11-28T10:00:05.000Z', {}, 500, '<synthetic>'),
        asst('2026-11-28T10:00:06.000Z', { sessionId: P }, 500),
      ]),
    ).toEqual([]);
  });

  it('classifies API errors: plan limit apart from overloaded and connection, never the text', () => {
    const out = pick([
      asst('2026-11-28T10:00:05.000Z', {}, 500),
      {
        type: 'system',
        subtype: 'api_error',
        sessionId: S,
        timestamp: '2026-11-28T10:01:00.000Z',
        error: { cause: { code: 'ECONNRESET' }, message: 'Connection error.' },
        retryAttempt: 1,
      },
      {
        type: 'system',
        subtype: 'api_error',
        sessionId: S,
        timestamp: '2026-11-28T10:01:01.000Z',
        error: { status: 529, error: { type: 'error', error: { type: 'overloaded_error' } } },
      },
      {
        type: 'assistant',
        sessionId: S,
        timestamp: '2026-11-28T10:02:00.000Z',
        isApiErrorMessage: true,
        error: 'rate_limit',
        message: {
          id: 'e1',
          model: '<synthetic>',
          content: [{ type: 'text', text: "You've hit your limit · resets 3pm" }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: 'assistant',
        sessionId: S,
        timestamp: '2026-11-28T10:03:00.000Z',
        isApiErrorMessage: true,
        error: 'server_error',
        message: {
          id: 'e2',
          model: '<synthetic>',
          content: [
            { type: 'text', text: 'API Error: 500 {"type":"error","error":{"type":"api_error"}}' },
          ],
        },
      },
    ]).filter((r) => r.kind === 'api-error');
    expect(out).toEqual([
      expect.objectContaining({ category: 'connection', fatal: false, model: 'claude-opus-5-5' }),
      expect.objectContaining({ category: 'overloaded', fatal: false, status: 529 }),
      expect.objectContaining({ category: 'plan-limit', fatal: true, model: 'claude-opus-5-5' }),
      expect.objectContaining({ category: 'server-error', fatal: true, status: 500 }),
    ]);
    expect(JSON.stringify(out)).not.toMatch(/limit ·|Connection error/);
  });

  it('reads error: rate_limit as plan-limit only with the limit text, else rate-limit', () => {
    const refusal = (text: string) => ({
      type: 'assistant',
      sessionId: S,
      timestamp: '2026-11-28T10:02:00.000Z',
      isApiErrorMessage: true,
      error: 'rate_limit',
      message: { id: 'e', model: '<synthetic>', content: [{ type: 'text', text }] },
    });
    const cat = (text: string) =>
      pick([refusal(text)]).find((r) => r.kind === 'api-error') as { category: string } | undefined;
    expect(cat("You've hit your limit · resets 3pm")?.category).toBe('plan-limit');
    expect(cat('Claude AI usage limit reached|1764000000')?.category).toBe('plan-limit');
    expect(
      cat(
        'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}',
      )?.category,
    ).toBe('rate-limit');
  });
});
