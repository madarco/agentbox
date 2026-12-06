// `status --inspect` reads live status from the hub, but a status read must
// never start a stopped local hub: its spinner would land in `--json` stdout.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The listing reads state.json and its cache files under ~/.agentbox.
process.env['HOME'] = mkdtempSync(join(tmpdir(), 'agentbox-live-status-quiet-home-'));

const hubs = vi.hoisted(() => ({ remote: false }));
const resolveHubApiTarget = vi.fn(async () => null);
vi.mock('../src/commands/control-plane.js', () => ({ resolveHubApiTarget }));
vi.mock('../src/commands/hub.js', () => ({
  resolveHubTarget: async (_url?: string, opts: { preferLocal?: boolean } = {}) =>
    hubs.remote && !opts.preferLocal
      ? { mode: 'remote', url: 'https://cp.example', token: 'k', onThisMachine: false }
      : { mode: 'local', url: 'http://127.0.0.1:1', token: 't', onThisMachine: true },
}));
vi.mock('@agentbox/sandbox-core', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-core')>()),
  // A vz box here: beside a control box, a non-quiet listing would start this hub.
  readState: async () => ({ version: 1, boxes: [{ id: 'vz-1', provider: 'vz' }] }),
}));
vi.mock('node:fs/promises', async (orig) => {
  const real = await orig<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: async (...a: Parameters<typeof real.readFile>) => {
      if (String(a[0]).endsWith('hub-boxes-cache.local.json')) {
        return JSON.stringify({
          version: 1,
          fetchedAt: '2026-11-25T00:00:00Z',
          boxes: [{ id: 'b1', agentStatus: { claude: { state: 'working' } } }],
        });
      }
      return real.readFile(...a);
    },
  };
});

const { fetchBoxListing } = await import('../src/control-plane/hub-list.js');
const { hubRowFor } = await import('../src/commands/inspect.js');

beforeEach(() => {
  resolveHubApiTarget.mockClear();
  hubs.remote = false;
});

describe('quiet hub listing', () => {
  it('fetchBoxListing({ quiet }) asks the resolver not to autostart', async () => {
    await fetchBoxListing({ quiet: true });
    expect(resolveHubApiTarget).toHaveBeenCalledWith(undefined, { quiet: true });
  });
  it('inspect reads quietly, and a cached listing is not live status', async () => {
    expect(await hubRowFor({ id: 'b1' })).toBeNull();
    expect(resolveHubApiTarget).toHaveBeenCalledWith(undefined, { quiet: true });
  });
  it("beside a control box, never starts this machine's hub either", async () => {
    hubs.remote = true;
    await fetchBoxListing({ quiet: true });
    expect(resolveHubApiTarget).toHaveBeenCalledWith(undefined, { quiet: true });
    expect(resolveHubApiTarget).toHaveBeenCalledWith(undefined, {
      preferLocal: true,
      quiet: true,
    });
  });
});
