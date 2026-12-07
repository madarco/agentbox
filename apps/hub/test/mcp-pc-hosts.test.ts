// `PC <device>` on the MCP library: the pinned PC and its presence on each row,
// and the refusal of a pcHostId this hub does not know.
import { describe, expect, it } from 'vitest';
import { pcHostIdProblem, withPcHosts, type McpPcHostDeps } from '../app/(mcp)/lib/pc-hosts';

const deps: McpPcHostDeps = {
  machines: async () => [
    { id: 'mac-1', label: 'MacBook', self: true, online: true },
    { id: 'pc-2', label: 'Desktop', self: false, online: false },
  ],
};
const rec = (placement: 'pc' | 'hub', pcHostId?: string) => ({
  def: { placement, ...(pcHostId ? { pcHostId } : {}) },
});

describe('MCP pc hosts', () => {
  it('adds the pinned PC and its presence to pc rows only', async () => {
    const rows = await withPcHosts(
      [rec('pc', 'pc-2'), rec('pc'), rec('hub'), rec('pc', 'gone-3')],
      deps,
    );
    expect(rows[0]!.pcHost).toEqual({
      id: 'pc-2',
      label: 'Desktop',
      self: false,
      online: false,
      known: true,
    });
    expect(rows[1]!.pcHost).toBeUndefined();
    expect(rows[2]!.pcHost).toBeUndefined();
    expect(rows[3]!.pcHost).toMatchObject({ id: 'gone-3', known: false, online: false });
  });

  it('refuses an unknown pcHostId and accepts a known one', async () => {
    expect(await pcHostIdProblem('mac-1', deps)).toBeNull();
    expect(await pcHostIdProblem(undefined, deps)).toBeNull();
    expect(await pcHostIdProblem('nope', deps)).toMatch(/not an enrolled PC/);
    // A hub that cannot list its machines does not block the write.
    expect(await pcHostIdProblem('nope', { machines: async () => null })).toBeNull();
  });
});
