import { describe, expect, it } from 'vitest';
import { dropHostOpencodeMcp } from '../src/mcp-scrub.js';

describe('the opencode create-time scrub', () => {
  it("drops only this PC's servers from a box copy", () => {
    const box =
      '{ // c\n "mcp": { "linear": {"environment":{"K":"s"}}, "mine": {}, "servers": {} } }';
    expect(JSON.parse(dropHostOpencodeMcp(box, new Set(['linear']))!)).toEqual({
      mcp: { mine: {}, servers: {} },
    });
    expect(JSON.parse(dropHostOpencodeMcp(box, null)!)).toEqual({ mcp: { servers: {} } });
    expect(dropHostOpencodeMcp(box, new Set(['x']))).toBeNull();
    expect(dropHostOpencodeMcp('{ broken', null)).toBeNull();
  });
});
