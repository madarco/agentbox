import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HOME = mkdtempSync(join(tmpdir(), 'agentbox-mcp-box-'));

const { describe, expect, it } = await import('vitest');
const { renderBoxMcpLines } = await import('../src/commands/mcp-box.js');

const row = (over: Record<string, unknown>) => ({
  name: 'x',
  placement: 'box' as const,
  held: true,
  wanted: true,
  behind: false,
  enabled: true,
  binding: null,
  ...over,
});

describe('the status MCP section', () => {
  it('lists held and incoming servers with what the next sync does', () => {
    const lines = renderBoxMcpLines(
      {
        boxId: 'b1',
        library: true,
        servers: [
          row({ name: 'linear' }),
          row({
            name: 'notion',
            placement: 'hub',
            lastCall: { at: 't', tool: 'search', decision: 'allowed', durationMs: 3 },
          }),
          row({ name: 'figma', placement: 'pc', wanted: false, behind: true, binding: 'exclude' }),
          row({ name: 'sentry', placement: 'hub', held: false, behind: true }),
          row({ name: 'unused', held: false, wanted: false }),
        ],
      },
      'my-box',
    );
    expect(lines).toEqual([
      '  linear  box  in box',
      '  notion  hub  in box  last call search (allowed, t)',
      '  figma   pc   removed at next sync  box binding: off',
      '  sentry  hub  added at next sync',
      '  apply with: agentbox mcp sync my-box',
    ]);
  });

  it('prints nothing without a library and "(none)" with an empty set', () => {
    expect(renderBoxMcpLines({ boxId: 'b', library: false, servers: [] })).toEqual([]);
    expect(renderBoxMcpLines({ boxId: 'b', library: true, servers: [] })).toEqual(['  (none)']);
  });
});

describe('box-supplied text', () => {
  it('reaches the terminal without control characters', async () => {
    const { printable } = await import('../src/commands/mcp-box.js');
    expect(printable('ok\u001b]0;pwned\u0007 \u009b')).toBe('ok ]0;pwned   ');
    const lines = renderBoxMcpLines({
      boxId: 'b',
      library: true,
      servers: [
        row({
          name: 'x',
          lastCall: { at: 't', tool: 'evil\u001b[2J', decision: 'allowed', durationMs: 1 },
        }),
      ],
    });
    expect(lines[0]).not.toMatch(/\u001b/);
  });
});
