import { describe, expect, it } from 'vitest';
import { addBody, compareMcp, mcpServerProblems } from '../src/commands/mcp-library.js';
import { mcpSelectionFromFlags } from '../src/lib/mcp/selection.js';
import type { McpServerRecordView } from '@agentbox/hub-api';
import type { ScannedMcpServer } from '@agentbox/sandbox-core';

const hubRec = (
  over: Partial<McpServerRecordView['def']> = {},
  secrets = [{ key: 'API_KEY', set: true }],
): McpServerRecordView => ({
  def: {
    name: 'fake',
    transport: 'stdio',
    command: 'node',
    args: ['/x.js'],
    env: { API_KEY: { secret: 'API_KEY' } },
    placement: 'box',
    source: { kind: 'manual' },
    version: 'v1',
    ...over,
  },
  secrets,
});

const pc = (name: string, args: string[]): ScannedMcpServer => ({
  name,
  hostName: name,
  def: {
    name,
    transport: 'stdio',
    command: 'node',
    args,
    env: { API_KEY: { secret: 'API_KEY' } },
    placement: 'box',
    source: { kind: 'pc-scan', hostId: 'mac', file: '~/.claude.json' },
  },
  secrets: { API_KEY: 'k' },
  agents: ['claude'],
  file: '~/.claude.json',
  scope: 'user',
});

describe('compareMcp', () => {
  it('pairs the PC with the hub by name, ignoring source and version', () => {
    const rows = compareMcp({ seeded: true, servers: [hubRec(), hubRec({ name: 'other' })] }, [
      pc('fake', ['/x.js']),
      pc('mine', ['/m.js']),
    ]);
    expect(rows.map((r) => [r.name, r.status])).toEqual([
      ['fake', 'in-sync'],
      ['mine', 'only-pc'],
      ['other', 'only-hub'],
    ]);
    const differs = compareMcp({ seeded: true, servers: [hubRec()] }, [pc('fake', ['/y.js'])]);
    expect(differs[0]!.status).toBe('differs');
  });
});

describe('mcp add', () => {
  it('builds a stdio definition with secret references only', () => {
    const { def, secrets } = addBody('fake', {
      command: '/home/u/.nvm/versions/node/v22/bin/node',
      arg: ['/x.js'],
      env: { MODE: 'test' },
      secret: { API_KEY: 'sk-123' },
    });
    expect(def).toEqual({
      name: 'fake',
      source: { kind: 'manual' },
      placement: 'box',
      transport: 'stdio',
      command: 'node',
      args: ['/x.js'],
      env: { MODE: { literal: 'test' }, API_KEY: { secret: 'API_KEY' } },
    });
    expect(secrets).toEqual({ API_KEY: 'sk-123' });
    expect(JSON.stringify(def)).not.toContain('sk-123');
  });

  it('splits secret-looking values out of a pasted entry', () => {
    const { def, secrets } = addBody('gh', {
      json: '{"command":"npx","args":["x"],"env":{"GITHUB_TOKEN":"ghp_abc","LOG":"info"}}',
    });
    expect(def.env).toEqual({ GITHUB_TOKEN: { secret: 'GITHUB_TOKEN' }, LOG: { literal: 'info' } });
    expect(secrets).toEqual({ GITHUB_TOKEN: 'ghp_abc' });
    expect(JSON.stringify(def)).not.toContain('ghp_abc');
  });

  it('expands ${VAR} into a secret in env, refuses it in args', () => {
    const { def, secrets } = addBody(
      'gh',
      { json: '{"command":"npx","env":{"GH":"${GH_TOKEN}"}}' },
      { GH_TOKEN: 'value-1' },
    );
    expect(def.env).toEqual({ GH: { secret: 'GH' } });
    expect(secrets).toEqual({ GH: 'value-1' });
    expect(() => addBody('gh', { json: '{"command":"npx","args":["--k=${GH_TOKEN}"]}' })).toThrow(
      /\$\{VAR\}/,
    );
    expect(() =>
      addBody('gh', { json: '{"command":"npx","env":{"GH":"${NOPE_UNSET}"}}' }, {}),
    ).toThrow(/NOPE_UNSET/);
  });

  it('refuses ${VAR} in --arg and defaults a PC path to pc placement', () => {
    expect(() => addBody('x', { command: 'npx', arg: ['--k=${TOKEN}'] })).toThrow(/\$\{VAR\}/);
    expect(addBody('srv', { command: 'node', arg: ['/Users/me/srv.js'] }).def.placement).toBe('pc');
    expect(
      addBody('srv', { command: 'node', arg: ['/Users/me/srv.js'], placement: 'box' }).def
        .placement,
    ).toBe('box');
    expect(() => addBody('a__b', { command: 'x' })).toThrow(/not an MCP server name/);
  });

  it('takes a pasted entry and refuses bad input', () => {
    const { def } = addBody('notion', {
      json: '{"type":"http","url":"https://mcp.notion.com/mcp"}',
      placement: 'hub',
    });
    expect(def).toMatchObject({
      transport: 'http',
      url: 'https://mcp.notion.com/mcp',
      placement: 'hub',
    });
    expect(() => addBody('Bad', { command: 'x' })).toThrow(/not an MCP server name/);
    expect(() => addBody('x', {})).toThrow(/--command/);
  });
});

describe('mcp test', () => {
  it('reports what would keep a server from running in a box', () => {
    expect(mcpServerProblems(hubRec())).toEqual([]);
    expect(mcpServerProblems(hubRec({}, [{ key: 'API_KEY', set: false }]))).toEqual([
      'secret API_KEY has no value',
    ]);
    expect(mcpServerProblems(hubRec({ command: 'uvx' })).join()).toMatch(/may not exist/);
  });
});

describe('mcpSelectionFromFlags', () => {
  it('maps the three flags', () => {
    expect(mcpSelectionFromFlags({})).toBeUndefined();
    expect(mcpSelectionFromFlags({ mcp: false })).toEqual({ none: true });
    expect(mcpSelectionFromFlags({ mcp: ['a'], skipMcp: ['b'] })).toEqual({
      include: ['a'],
      exclude: ['b'],
    });
  });
});
