import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MCP_BINDINGS_PATH,
  applyBindingChanges,
  custodyPathProblem,
  deleteMcpServer,
  emptyBindings,
  listMcpServers,
  markMcpSeeded,
  parseBindings,
  parseMcpServerInput,
  patchMcpServer,
  putMcpServer,
  readBindings,
  readMcpServer,
  resolveMcpValues,
  setMcpSecrets,
  looksLikeSecretKey,
  McpLibraryError,
  type McpLibraryStore,
} from '../src/index.js';

class MemStore implements McpLibraryStore {
  files = new Map<string, { data: Buffer; updatedAt: string }>();
  async get(path: string) {
    const f = this.files.get(path);
    return f ? { data: f.data } : null;
  }
  async put(path: string, data: Buffer) {
    expect(custodyPathProblem(path.split('/'))).toBeNull();
    this.files.set(path, { data, updatedAt: new Date().toISOString() });
  }
  async list(prefix = '') {
    return (
      [...this.files.entries()]
        // Whole segments, as the custody store lists.
        .filter(([p]) => !prefix || p === prefix || p.startsWith(`${prefix}/`))
        .map(([path, f]) => ({
          path,
          sha256: createHash('sha256').update(f.data).digest('hex'),
          updatedAt: f.updatedAt,
        }))
    );
  }
  async delete(path: string) {
    return this.files.delete(path);
  }
  text(): string {
    return [...this.files.values()].map((f) => f.data.toString('utf8')).join('\n');
  }
}

const linear = {
  name: 'linear',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@linear/mcp'],
  env: { LINEAR_API_KEY: { secret: 'LINEAR_API_KEY' }, LOG: { literal: 'info' } },
  placement: 'box',
  source: { kind: 'pc-scan', hostId: 'mac', file: '~/.claude.json' },
};

describe('parseMcpServerInput', () => {
  it('accepts a stdio and an http server and infers the transport', () => {
    expect(parseMcpServerInput(linear).ok).toBe(true);
    const http = parseMcpServerInput({
      name: 'notion',
      url: 'https://mcp.notion.com/mcp',
      headers: { Authorization: { secret: 'Authorization' } },
      placement: 'hub',
    });
    expect(http).toMatchObject({
      ok: true,
      value: { transport: 'http', source: { kind: 'manual' } },
    });
  });

  it('refuses bad names, the reserved name, mixed shapes and raw string values', () => {
    expect(parseMcpServerInput({ ...linear, name: '../x' }).ok).toBe(false);
    expect(parseMcpServerInput({ ...linear, name: 'agentbox' }).ok).toBe(false);
    expect(parseMcpServerInput({ ...linear, url: 'https://x' }).ok).toBe(false);
    expect(parseMcpServerInput({ ...linear, env: { K: 'raw' } }).ok).toBe(false);
    expect(parseMcpServerInput({ name: 'x', url: 'file:///etc/passwd' }).ok).toBe(false);
    expect(parseMcpServerInput({ ...linear, placement: 'cloud' }).ok).toBe(false);
  });

  it('refuses a credential in any plain field, and "__" in a name', () => {
    const base = { name: 'x', command: 'npx' };
    expect(parseMcpServerInput({ ...base, args: ['--api-key', 'abc'] })).toMatchObject({
      ok: false,
    });
    expect(parseMcpServerInput({ ...base, args: ['sk-abcdefghijklmnopqrst'] })).toMatchObject({
      ok: false,
    });
    expect(
      parseMcpServerInput({ ...base, env: { T: { literal: 'ghp_abcdefghijklmnopqrstuv' } } }),
    ).toMatchObject({ ok: false });
    expect(
      parseMcpServerInput({ name: 'u', url: 'https://x.example/mcp?token=abc' }),
    ).toMatchObject({ ok: false });
    expect(parseMcpServerInput({ name: 'u', url: 'https://user:pw@x.example/mcp' })).toMatchObject({
      ok: false,
    });
    expect(parseMcpServerInput({ ...base, args: ['-y', '@acme/mcp', '--port', '8080'] }).ok).toBe(
      true,
    );
    expect(parseMcpServerInput({ ...base, name: 'a__b' })).toMatchObject({ ok: false });
  });

  it('flags secret-looking keys', () => {
    for (const k of ['API_KEY', 'GITHUB_TOKEN', 'CLIENT_SECRET', 'Authorization', 'DB_PASSWORD']) {
      expect(looksLikeSecretKey(k)).toBe(true);
    }
    for (const k of ['LOG_LEVEL', 'HOME', 'Accept']) expect(looksLikeSecretKey(k)).toBe(false);
  });
});

describe('the mcp custody library', () => {
  it('stores the definition without the value and the value under secrets/', async () => {
    const store = new MemStore();
    const rec = await putMcpServer(store, linear, {
      secrets: { LINEAR_API_KEY: 'lin_api_SECRET123' },
    });
    expect(rec.secrets).toEqual([
      { key: 'LINEAR_API_KEY', set: true, updatedAt: expect.any(String) as string },
    ]);
    expect([...store.files.keys()].sort()).toEqual([
      'mcp/.version-key',
      'mcp/secrets/linear/LINEAR_API_KEY',
      'mcp/servers/linear.json',
    ]);
    const def = (await store.get('mcp/servers/linear.json'))!.data.toString('utf8');
    expect(def).not.toContain('lin_api_SECRET123');
    expect(JSON.stringify(await listMcpServers(store))).not.toContain('lin_api_SECRET123');
    expect(await resolveMcpValues(store, rec.def)).toEqual({
      env: { LINEAR_API_KEY: 'lin_api_SECRET123', LOG: 'info' },
      headers: {},
      missing: [],
    });
  });

  it('bumps the version when a secret changes, not when nothing does', async () => {
    const store = new MemStore();
    const a = await putMcpServer(store, linear, { secrets: { LINEAR_API_KEY: 'one' } });
    const same = await putMcpServer(store, linear);
    expect(same.def.version).toBe(a.def.version);
    const b = await setMcpSecrets(store, 'linear', { LINEAR_API_KEY: 'two' });
    expect(b.def.version).not.toBe(a.def.version);
    const c = await setMcpSecrets(store, 'linear', { LINEAR_API_KEY: null });
    expect(c.secrets).toEqual([{ key: 'LINEAR_API_KEY', set: false }]);
    expect(await resolveMcpValues(store, c.def)).toMatchObject({ missing: ['LINEAR_API_KEY'] });
  });

  it('keys the secret part of the version with a hub-local HMAC key', async () => {
    const a = new MemStore();
    const b = new MemStore();
    const ra = await putMcpServer(a, linear, { secrets: { LINEAR_API_KEY: 'same' } });
    const rb = await putMcpServer(b, linear, { secrets: { LINEAR_API_KEY: 'same' } });
    // Same definition and value, different hubs: an outsider can't recompute it.
    expect(ra.def.version).not.toBe(rb.def.version);
    expect((await a.get('mcp/.version-key'))!.data.length).toBe(32);
    expect((await listMcpServers(a)).servers.map((s) => s.def.name)).toEqual(['linear']);
  });

  it('stops a delete before anything is removed when the bindings file is corrupt', async () => {
    const store = new MemStore();
    await putMcpServer(store, linear, { secrets: { LINEAR_API_KEY: 'k' } });
    await store.put(MCP_BINDINGS_PATH, Buffer.from('{not json'));
    await expect(deleteMcpServer(store, 'linear')).rejects.toThrow(/not valid JSON/);
    expect(await readMcpServer(store, 'linear')).not.toBeNull();
    expect(await store.get('mcp/secrets/linear/LINEAR_API_KEY')).not.toBeNull();
  });

  it('patches allowed fields only and validates the result', async () => {
    const store = new MemStore();
    await putMcpServer(store, linear);
    const r = await patchMcpServer(store, 'linear', { placement: 'hub', enabled: false });
    expect(r.def).toMatchObject({ placement: 'hub', enabled: false, name: 'linear' });
    await expect(patchMcpServer(store, 'linear', { name: 'other' })).rejects.toThrow(
      McpLibraryError,
    );
    await expect(patchMcpServer(store, 'linear', { url: 'https://x' })).rejects.toThrow(/no url/);
    await expect(patchMcpServer(store, 'nope', { enabled: true })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('keeps a stored definition the stricter check refuses listable, togglable and deletable', async () => {
    const store = new MemStore();
    const legacy = {
      name: 'old',
      transport: 'stdio',
      command: 'npx',
      args: ['srv', '--token', 'abc'],
      placement: 'box',
      source: { kind: 'manual' },
      version: 'v0',
    };
    await store.put('mcp/servers/old.json', Buffer.from(JSON.stringify(legacy)));
    expect((await listMcpServers(store)).servers.map((r) => r.def.name)).toEqual(['old']);
    const off = await patchMcpServer(store, 'old', { enabled: false });
    expect(off.def.enabled).toBe(false);
    await expect(patchMcpServer(store, 'old', { command: 'node' })).rejects.toThrow(
      /follows --token/,
    );
    await expect(patchMcpServer(store, 'old', { placement: 'hub' })).rejects.toThrow(
      /follows --token/,
    );
    const fixed = await patchMcpServer(store, 'old', { args: ['srv'] });
    expect(fixed.def.args).toEqual(['srv']);
    expect(await deleteMcpServer(store, 'old')).toBe(true);
  });

  it('rejects a body whose name differs from the path', async () => {
    await expect(putMcpServer(new MemStore(), linear, { name: 'other' })).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });

  it('deletes the server, its secrets, its oauth file and its bindings', async () => {
    const store = new MemStore();
    await putMcpServer(store, linear, { secrets: { LINEAR_API_KEY: 'k' } });
    await store.put('mcp/oauth/linear.json', Buffer.from('{}'));
    const doc = applyBindingChanges(emptyBindings(), 'global', undefined, {
      linear: 'exclude',
      other: 'include',
    });
    await store.put(MCP_BINDINGS_PATH, Buffer.from(JSON.stringify(doc)));
    expect(await deleteMcpServer(store, 'linear')).toBe(true);
    expect(await readMcpServer(store, 'linear')).toBeNull();
    expect([...store.files.keys()].sort()).toEqual([MCP_BINDINGS_PATH, 'mcp/.version-key']);
    expect((await readBindings(store, { kind: 'mcp' })).global).toEqual({ other: 'include' });
  });

  it('reports seeded after the marker or the first server', async () => {
    const store = new MemStore();
    expect((await listMcpServers(store)).seeded).toBe(false);
    await markMcpSeeded(store);
    expect(await listMcpServers(store)).toEqual({ seeded: true, servers: [] });
  });

  it('mcp bindings accept server names skills would refuse, never mixed case', () => {
    const raw = { global: { linear_prod: 'include', Linear: 'include' } };
    expect(parseBindings(raw, 'mcp').global).toEqual({ linear_prod: 'include' });
    expect(parseBindings(raw).global).toEqual({});
  });

  it('refuses a mixed-case name, so two spellings never share one file', async () => {
    expect(parseMcpServerInput({ ...linear, name: 'Linear' }).ok).toBe(false);
    await expect(putMcpServer(new MemStore(), { ...linear, name: 'Linear' })).rejects.toMatchObject(
      {
        code: 'invalid_request',
      },
    );
  });
});

describe('timeoutMs', () => {
  it('is a whole number of ms from 1 s to 14 min, patchable', async () => {
    const base = { name: 'slow', url: 'https://s.example/mcp', placement: 'hub' };
    expect(parseMcpServerInput({ ...base, timeoutMs: 600_000 })).toMatchObject({
      ok: true,
      value: { timeoutMs: 600_000 },
    });
    for (const bad of [999, 15 * 60_000, 1.5, '60000']) {
      expect(parseMcpServerInput({ ...base, timeoutMs: bad }).ok).toBe(false);
    }
    const store = new MemStore();
    await putMcpServer(store, base);
    const rec = await patchMcpServer(store, 'slow', { timeoutMs: 120_000 });
    expect(rec.def.timeoutMs).toBe(120_000);
  });
});
