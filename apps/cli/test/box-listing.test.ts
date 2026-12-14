import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetTempAgentboxHome } from '../../../scripts/test-home.js';

// Redirect HOME before importing anything that resolves ~/.agentbox — the box
// listing caches and state.json live there and apps/cli tests share the real
// home otherwise.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'agentbox-box-listing-home-'));
process.env['HOME'] = TEST_HOME;

type Probe = { mode: 'local' | 'remote'; url: string; token: string; onThisMachine: boolean };

// Mutable resolver behavior, hoisted so the vi.mock factories (hoisted above the
// imports) can reach it. `probe`/`target` are the configured hub; `localProbe`/
// `localTarget` this machine's hub, answered under `preferLocal`.
const state = vi.hoisted(() => ({
  probe: null as Probe | null,
  target: null as { url: string; apiKey: string } | null,
  localProbe: null as Probe | null,
  localTarget: null as { url: string; apiKey: string } | null,
  records: [] as { id: string; provider?: string }[],
  apiCalls: [] as unknown[],
}));
vi.mock('../src/commands/hub.js', () => ({
  resolveHubTarget: async (_url?: string, opts: { preferLocal?: boolean } = {}) =>
    opts.preferLocal ? (state.localProbe ?? state.probe) : state.probe,
}));
vi.mock('../src/commands/control-plane.js', () => ({
  resolveHubApiTarget: async (_url: unknown, opts: { preferLocal?: boolean } = {}) => {
    state.apiCalls.push(opts);
    return opts.preferLocal ? state.localTarget : state.target;
  },
}));
vi.mock('@agentbox/sandbox-core', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-core')>()),
  readState: async () => ({ version: 1, boxes: state.records }),
}));

const LOCAL_PROBE: Probe = {
  mode: 'local',
  url: 'http://127.0.0.1:59999',
  token: 't',
  onThisMachine: true,
};

async function listing() {
  const { fetchBoxListing } = await import('../src/control-plane/hub-list.js');
  return fetchBoxListing();
}

async function cachePath(hub: { name: 'local' | 'remote'; url: string }): Promise<string> {
  const { hubBoxesCachePath } = await import('../src/control-plane/hub-list.js');
  return hubBoxesCachePath(hub);
}

async function writeJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(data));
}

async function writeCache(
  hub: { name: 'local' | 'remote'; url: string },
  boxes: unknown[],
  fetchedAt: string,
): Promise<void> {
  await writeJson(await cachePath(hub), { version: 1, fetchedAt, boxes });
}

/** A hub stub answering every request with `status` + `body`. */
const servers: Server[] = [];
async function hub(status: number, body: unknown): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
}

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  projectId: 'p',
  agent: 'claude',
  status: 'running',
  task: id,
  provider: 'docker',
  branch: '',
  ...extra,
});

// Load (and transform) the listing's module graph once, outside any test's 5 s
// budget: on a busy CI runner the cold import alone came close to it, and the
// first test timed out.
beforeAll(async () => {
  await import('../src/control-plane/hub-list.js');
}, 60_000);

beforeEach(() => {
  // Fresh module registry each test → a fresh in-process memo, so one test's
  // memoized listing can't leak into the next.
  vi.resetModules();
  // And a fresh home: one test's cache files (or a timed-out test still
  // running) can never be read by the next.
  process.env['HOME'] = mkdtempSync(join(TEST_HOME, 'case-'));
  state.probe = LOCAL_PROBE;
  state.target = null; // default: unresolvable → the cache/offline path
  state.localProbe = null;
  state.localTarget = null;
  state.records = [];
  state.apiCalls = [];
});
afterEach(async () => {
  for (const s of servers.splice(0)) s.close();
  await resetTempAgentboxHome();
});
afterAll(async () => {
  await rm(TEST_HOME, { recursive: true, force: true });
});

describe('fetchBoxListing with one hub', () => {
  it('serves the cached payload marked stale when the hub is unreachable', async () => {
    await writeCache(
      { name: 'local', url: LOCAL_PROBE.url },
      [{ id: 'b1', name: 'api', provider: 'docker', status: 'running' }],
      '2026-07-29T12:00:00.000Z',
    );
    const l = await listing();
    expect(l.sources).toHaveLength(1);
    expect(l.sources[0]?.stale).toBe(true);
    expect(l.sources[0]?.fetchedAt).toBe('2026-07-29T12:00:00.000Z');
    expect(l.boxes.map((b) => [b.id, b.hub.name])).toEqual([['b1', 'local']]);
  });

  it('reports an empty stale listing (no fetchedAt) when there is no cache', async () => {
    const l = await listing();
    expect(l.sources).toEqual([
      { hub: { name: 'local', url: LOCAL_PROBE.url, mode: 'local' }, boxes: [], stale: true },
    ]);
    expect(l.boxes).toEqual([]);
  });

  it('flags a configured control box with no API key as no-token', async () => {
    state.probe = { mode: 'remote', url: 'https://hub.example', token: '', onThisMachine: false };
    state.localProbe = LOCAL_PROBE;
    const l = await listing();
    expect(l.sources).toEqual([
      {
        hub: { name: 'remote', url: 'https://hub.example', mode: 'remote' },
        boxes: [],
        stale: true,
        reason: 'no-token',
      },
    ]);
  });

  it('a 401 from a remote hub is "this computer was removed", not "unreachable"', async () => {
    const url = await hub(401, {
      error: { code: 'unauthorized', message: 'Missing or invalid credentials.' },
    });
    // Even with a cache on disk: a revoked PC must not be shown old boxes as if
    // the hub were merely down.
    await writeCache({ name: 'remote', url }, [row('b1')], '2026-07-29T12:00:00.000Z');
    state.probe = { mode: 'remote', url, token: 'abdev_revoked', onThisMachine: false };
    state.target = { url, apiKey: 'abdev_revoked' };
    const l = await listing();
    expect(l.sources).toEqual([
      {
        hub: { name: 'remote', url, mode: 'remote' },
        boxes: [],
        stale: true,
        reason: 'unauthorized',
        hubUrl: url,
      },
    ]);
  });

  it('the hint names the hub and the commands to run', async () => {
    const { hubUnauthorizedHint } = await import('../src/control-plane/unauthorized-hint.js');
    const hint = hubUnauthorizedHint('https://hub.example/', 'remote');
    expect(hint).toContain('https://hub.example');
    expect(hint).toContain('agentbox hub login https://hub.example');
    expect(hint).toContain('agentbox hub logout');
    expect(hubUnauthorizedHint(undefined, 'local')).toContain('agentbox hub restart');
  });

  it('ignores a cache written in the old registration schema', async () => {
    // A stale `{ registrations }` file from a pre-upgrade CLI must not be misread.
    const { legacyHubBoxesCachePath } = await import('../src/control-plane/hub-list.js');
    await writeJson(legacyHubBoxesCachePath(), {
      version: 1,
      fetchedAt: '2026-07-29T12:00:00.000Z',
      registrations: [{ boxId: 'x' }],
    });
    const l = await listing();
    expect(l.boxes).toEqual([]);
    expect(l.sources[0]?.stale).toBe(true);
  });
});

describe('per-hub cache files', () => {
  it('keys the local hub `local` and a remote one by a url hash', async () => {
    const { hubBoxesCachePath } = await import('../src/control-plane/hub-list.js');
    expect(hubBoxesCachePath({ name: 'local', url: 'http://127.0.0.1:8787' })).toBe(
      join(process.env['HOME']!, '.agentbox', 'hub-boxes-cache.local.json'),
    );
    const remote = hubBoxesCachePath({ name: 'remote', url: 'https://cp.example' });
    expect(remote).toMatch(/hub-boxes-cache\.[0-9a-f]{12}\.json$/);
    expect(remote).not.toContain('cp.example');
    expect(hubBoxesCachePath({ name: 'remote', url: 'https://other.example' })).not.toBe(remote);
  });

  it("reads the old single cache once as the configured hub's, then replaces it", async () => {
    const { legacyHubBoxesCachePath } = await import('../src/control-plane/hub-list.js');
    await writeJson(legacyHubBoxesCachePath(), {
      version: 1,
      fetchedAt: '2026-07-29T12:00:00.000Z',
      boxes: [row('old')],
    });
    // Offline: the old file is this hub's cache.
    expect((await listing()).boxes.map((b) => b.id)).toEqual(['old']);
    expect(existsSync(legacyHubBoxesCachePath())).toBe(true);

    // Online: the hub's own file is written, token-free, and the old one goes.
    vi.resetModules();
    const url = await hub(200, { boxes: [row('fresh')] });
    state.probe = { mode: 'remote', url, token: 'SECRET_KEY', onThisMachine: false };
    state.target = { url, apiKey: 'SECRET_KEY' };
    expect((await listing()).boxes.map((b) => b.id)).toEqual(['fresh']);
    expect(existsSync(legacyHubBoxesCachePath())).toBe(false);
    const own = readFileSync(await cachePath({ name: 'remote', url }), 'utf8');
    expect(own).toContain('fresh');
    expect(own).not.toContain('SECRET_KEY');
  });
});

describe('fetchBoxListing beside a control box', () => {
  async function twoHubs(remote: { status: number; body: unknown } | null, localBody: unknown) {
    const remoteUrl = remote ? await hub(remote.status, remote.body) : 'http://127.0.0.1:1';
    const localUrl = await hub(200, localBody);
    state.probe = { mode: 'remote', url: remoteUrl, token: 'RK', onThisMachine: false };
    state.target = { url: remoteUrl, apiKey: 'RK' };
    state.localProbe = { mode: 'local', url: localUrl, token: 'LK', onThisMachine: true };
    state.localTarget = { url: localUrl, apiKey: 'LK' };
    return { remoteUrl, localUrl };
  }

  it("merges this machine's own boxes under the control box's, tagged by hub", async () => {
    state.records = [{ id: 'vz-1', provider: 'vz' }];
    const { remoteUrl, localUrl } = await twoHubs(
      { status: 200, body: { boxes: [row('cloud-1', { provider: 'e2b' })] } },
      {
        boxes: [
          row('vz-1', { provider: 'vz', hostedHere: true }),
          // An adopted copy of a control-box box: the remote source's, not this one's.
          row('adopted', { provider: 'e2b', hostedHere: false }),
        ],
      },
    );
    const l = await listing();
    expect(l.sources.map((s) => [s.hub.name, s.stale, s.boxes.map((b) => b.id)])).toEqual([
      ['remote', false, ['cloud-1']],
      ['local', false, ['vz-1']],
    ]);
    expect(l.boxes.map((b) => [b.id, b.hub])).toEqual([
      ['cloud-1', { name: 'remote', url: remoteUrl }],
      ['vz-1', { name: 'local', url: localUrl }],
    ]);
  });

  it('a control box that is down no longer empties `ls`: local rows stay live', async () => {
    state.records = [{ id: 'vz-1', provider: 'vz' }];
    await twoHubs(null, { boxes: [row('vz-1', { provider: 'vz', hostedHere: true })] });
    await writeCache(
      { name: 'remote', url: 'http://127.0.0.1:1' },
      [row('cloud-1', { provider: 'e2b' })],
      '2026-07-29T12:00:00.000Z',
    );
    const l = await listing();
    expect(l.sources.map((s) => [s.hub.name, s.stale, s.boxes.map((b) => b.id)])).toEqual([
      ['remote', true, ['cloud-1']],
      ['local', false, ['vz-1']],
    ]);
  });

  it('a control box that refuses this computer still leaves the local rows', async () => {
    state.records = [{ id: 'vz-1', provider: 'vz' }];
    await twoHubs(
      { status: 401, body: { error: { code: 'unauthorized', message: 'no' } } },
      { boxes: [row('vz-1', { provider: 'vz', hostedHere: true })] },
    );
    const l = await listing();
    expect(l.sources.map((s) => [s.hub.name, s.reason ?? null])).toEqual([
      ['remote', 'unauthorized'],
      ['local', null],
    ]);
    expect(l.boxes.map((b) => b.id)).toEqual(['vz-1']);
  });

  it('starts the local hub only when it owns boxes here, and never under quiet', async () => {
    await twoHubs({ status: 200, body: { boxes: [] } }, { boxes: [] });
    state.records = [{ id: 'e-1', provider: 'e2b' }]; // nothing owned here
    await listing();
    expect(state.apiCalls).toContainEqual({ preferLocal: true, quiet: true });

    vi.resetModules();
    state.apiCalls = [];
    state.records = [{ id: 'vz-1', provider: 'vz' }];
    await listing();
    expect(state.apiCalls).toContainEqual({ preferLocal: true, quiet: false });

    vi.resetModules();
    state.apiCalls = [];
    const { fetchBoxListing } = await import('../src/control-plane/hub-list.js');
    await fetchBoxListing({ quiet: true });
    expect(state.apiCalls).toContainEqual({ preferLocal: true, quiet: true });
  });

  it('a thin client with nothing here and no local hub shows one hub', async () => {
    state.probe = {
      mode: 'remote',
      url: await hub(200, { boxes: [row('c')] }),
      token: 'RK',
      onThisMachine: false,
    };
    state.target = { url: state.probe.url, apiKey: 'RK' };
    state.localProbe = {
      mode: 'local',
      url: 'http://127.0.0.1:1',
      token: 'LK',
      onThisMachine: true,
    };
    state.localTarget = { url: 'http://127.0.0.1:1', apiKey: 'LK' };
    const l = await listing();
    expect(l.sources.map((s) => s.hub.name)).toEqual(['remote']);
  });
});
