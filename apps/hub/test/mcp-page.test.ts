import { describe, expect, it } from 'vitest';
import type { McpCompareRowView, McpServerRecordView } from '@agentbox/hub-api';
import {
  authLabel,
  defaultTargets,
  mcpSyncPlan,
  policyOf,
  rowAction,
  sendFailed,
  serverTarget,
  statusLabel,
} from '../app/(mcp)/components/mcp-sync';
import { bodyOf, EMPTY, parsePastedEntry } from '../app/(mcp)/components/add-server-form';

const row = (
  name: string,
  status: McpCompareRowView['status'],
  agents: string[] = [],
): McpCompareRowView => ({
  name,
  status,
  agents,
});

const rec = (over: Partial<McpServerRecordView> = {}): McpServerRecordView => ({
  def: {
    name: 'x',
    transport: 'http',
    url: 'https://x.test/mcp',
    placement: 'hub',
    source: { kind: 'manual' },
    version: 'v',
  },
  secrets: [],
  ...over,
});

describe('MCP page helpers', () => {
  it('labels status, auth and the next step', () => {
    expect(statusLabel(row('a', 'same'), 'MacBook', true)).toBe('On Hub and MacBook');
    expect(statusLabel(row('a', 'local-only'), 'MacBook', true)).toBe('Only on MacBook');
    expect(statusLabel({ ...row('a', 'differs'), differs: ['args'] }, 'M', true)).toBe(
      'Differs (args)',
    );
    expect(statusLabel(row('a', 'unknown'), 'MacBook', false)).toBe('MacBook offline');

    expect(authLabel(rec({ secrets: [{ key: 'K', set: false }] }))).toBe('Key missing');
    expect(authLabel(rec({ secrets: [{ key: 'K', set: true }] }))).toBe('Key set');
    expect(authLabel(rec({ auth: { kind: 'oauth', state: 'connected' } }))).toBe('Connected');
    expect(authLabel(rec({ auth: { kind: 'oauth', state: 'login' } }))).toBe('Login needed');

    expect(rowAction(row('a', 'local-only'), undefined, true)).toBe('pull');
    expect(rowAction(row('a', 'hub-only'), rec(), true)).toBe('send');
    expect(rowAction(row('a', 'hub-only'), rec(), false)).toBeNull();
    expect(
      rowAction(row('a', 'same'), rec({ auth: { kind: 'oauth', state: 'expired' } }), true),
    ).toBe('connect');
    expect(rowAction(row('a', 'same'), rec({ secrets: [{ key: 'K', set: false }] }), true)).toBe(
      'set-key',
    );
  });

  it('plans Sync all: pull machine-only, send hub-only, leave differing and keyless ones', () => {
    const plan = mcpSyncPlan(
      [
        row('a', 'local-only'),
        row('b', 'hub-only', ['codex']),
        row('c', 'differs'),
        row('d', 'same'),
        row('e', 'hub-only'),
      ],
      new Set(['e']),
    );
    expect(plan.pull).toEqual(['a']);
    expect(plan.send).toEqual([{ name: 'b', targets: ['codex'] }]);
    expect(plan.skipped.map((s) => s.name)).toEqual(['c', 'e']);
    expect(defaultTargets([])).toEqual(['claude']);
    const off = mcpSyncPlan([
      {
        ...row('f', 'hub-only'),
        hub: { placement: 'box', enabled: false, version: 'v', transport: 'stdio', target: 'x' },
      },
      { ...row('g', 'hub-only'), pcUnreadable: '~/.claude.json: bad' },
    ]);
    expect(off.send).toEqual([]);
    expect(off.skipped.map((x) => x.name)).toEqual(['f', 'g']);
    expect(statusLabel({ ...row('g', 'hub-only'), pcUnreadable: 'x' }, 'Mac', true)).toContain(
      'unreadable',
    );
  });

  it('writes every listed tool into one list', () => {
    expect(policyOf({ b: 'ask', a: 'allow', c: 'deny' })).toEqual({
      allow: ['a'],
      confirm: ['b'],
      deny: ['c'],
    });
  });

  it('flags a send with a refused target', () => {
    expect(
      sendFailed({
        name: 'a',
        status: 'sent',
        targets: [{ target: 'claude', file: '~/.claude.json', status: 'refused', reason: 'x' }],
      }),
    ).toBe(true);
    expect(serverTarget('http', 'https://mcp.linear.app/mcp')).toBe('http mcp.linear.app/mcp');
  });

  it('turns a pasted entry into the form, keys named like credentials marked secret', () => {
    const f = parsePastedEntry(
      JSON.stringify({
        mcpServers: {
          Linear: {
            command: 'npx',
            args: ['-y', '@linear/mcp'],
            env: { LINEAR_API_KEY: 'v', LOG: 'info' },
          },
        },
      }),
      '',
    );
    expect(f).toMatchObject({
      name: 'linear',
      transport: 'stdio',
      command: 'npx',
      args: '-y\n@linear/mcp',
    });
    expect(f.rows).toEqual([
      { key: 'LINEAR_API_KEY', value: 'v', secret: true },
      { key: 'LOG', value: 'info', secret: false },
    ]);
    const remote = parsePastedEntry('{"url":"https://x.test/sse","type":"sse"}', 'x');
    expect(remote).toMatchObject({ name: 'x', transport: 'sse', placement: 'hub' });
    expect(() => parsePastedEntry('{"a":{},"b":{}}', '')).toThrow();

    const body = bodyOf({ ...f, placement: 'box' }, false);
    expect(body).toMatchObject({
      name: 'linear',
      args: ['-y', '@linear/mcp'],
      env: { LINEAR_API_KEY: { secret: 'LINEAR_API_KEY' }, LOG: { literal: 'info' } },
      secrets: { LINEAR_API_KEY: 'v' },
      enabled: false,
    });
    expect(
      bodyOf({ ...EMPTY, name: 'n', transport: 'http', url: ' https://x ' }, true),
    ).toMatchObject({
      url: 'https://x',
    });
  });
});
