import { describe, expect, it } from 'vitest';
import { McpConfigError, parseMcpRaw, parseMcpSection } from '../src/mcp-spec.js';
import { parseConfig } from '../src/config.js';

describe('agentbox.yaml mcp:', () => {
  it('takes library names and .mcp.json-shaped entries', () => {
    expect(
      parseMcpRaw([
        'linear',
        { name: 'docs', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${T}' } },
        { name: 'pw', command: 'npx', args: ['-y', '@playwright/mcp'] },
      ]),
    ).toEqual([
      { name: 'linear', bind: true },
      {
        name: 'docs',
        entry: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${T}' } },
      },
      { name: 'pw', entry: { command: 'npx', args: ['-y', '@playwright/mcp'] } },
    ]);
  });

  it('fails loud on a typo', () => {
    expect(() => parseMcpRaw({ linear: null })).toThrow(McpConfigError);
    expect(() => parseMcpRaw([{ name: 'x', comand: 'npx' }])).toThrow(/not a known field/);
    expect(() => parseMcpRaw([{ name: 'x' }])).toThrow(/command or a url/);
    expect(() => parseMcpRaw([{ name: 'Bad Name', command: 'npx' }])).toThrow(McpConfigError);
    expect(() => parseMcpRaw(['a', 'a'])).toThrow(/twice/);
    expect(() => parseMcpRaw([{ name: 'x', command: 'npx', url: 'https://x' }])).toThrow(/both/);
  });

  it('reads the section from a file and the supervisor accepts the key', () => {
    expect(parseMcpSection('mcp: [linear]\n')).toEqual([{ name: 'linear', bind: true }]);
    expect(parseMcpSection('services: {}\n')).toEqual([]);
    const cfg = parseConfig('mcp: [linear]\n');
    expect(cfg.warnings ?? []).toEqual([]);
  });
});
