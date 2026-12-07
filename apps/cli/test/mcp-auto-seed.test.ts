import { describe, expect, it } from 'vitest';
import { describeForSeed } from '../src/lib/mcp/auto-seed.js';

describe('the first-seed summary', () => {
  it('names servers, transport, command or url host and key names, never values', () => {
    const text = describeForSeed([
      {
        name: 'linear',
        def: { transport: 'stdio', command: 'npx' },
        secrets: { LINEAR_API_KEY: 'lin_api_x' },
      },
      {
        name: 'notion',
        def: { transport: 'http', url: 'https://mcp.notion.com/mcp?x=1' },
        secrets: {},
      },
    ]);
    expect(text).toBe('linear  stdio  npx  keys: LINEAR_API_KEY\nnotion  http  mcp.notion.com');
    expect(text).not.toContain('lin_api_x');
  });
});
