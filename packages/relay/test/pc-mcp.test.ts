import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { mcpGrantPin, writeMcpGrant } from '@agentbox/config';
import type { McpServerDef } from '@agentbox/core';
import { PcMcpError, PcMcpHost, pcServerEnv } from '../src/pc-mcp.js';
import { matchesToolGlob } from '@agentbox/core';

const FIXTURE = fileURLToPath(new URL('./fixtures/pc-mcp-server.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'agentbox-pc-mcp-'));
const globalFile = join(root, 'global-mcp.yaml');
const projectFile = join(root, 'project-mcp.yaml');
const folder = join(root, 'checkout');
mkdirSync(folder, { recursive: true });

function def(over: Partial<McpServerDef> = {}): McpServerDef {
  return {
    name: 'figma',
    transport: 'stdio',
    command: process.execPath,
    args: [FIXTURE],
    env: { PC_SECRET: { secret: 'PC_SECRET' } },
    placement: 'pc',
    source: { kind: 'manual' },
    version: 'v1',
    ...over,
  };
}

const hosts: PcMcpHost[] = [];
function host(): PcMcpHost {
  const h = new PcMcpHost({
    env: {
      ...process.env,
      PC_SECRET: 'only-on-the-pc',
      AGENTBOX_RELAY_ADMIN_TOKEN: 'tok',
      POSTGRES_URL: 'postgres://hub-secret',
    },
    neutralDir: join(root, 'neutral'),
    grantFiles: { global: globalFile, project: projectFile },
  });
  hosts.push(h);
  return h;
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.close()));
  rmSync(globalFile, { force: true });
  rmSync(projectFile, { force: true });
});

const sig = () => AbortSignal.timeout(10_000);
const req = (id: number, method: string, params?: unknown) => ({
  jsonrpc: '2.0',
  id,
  method,
  ...(params !== undefined ? { params } : {}),
});
const textOf = (m: unknown): string =>
  (m as { result: { content: { text: string }[] } }).result.content[0]!.text;

async function grant(d: McpServerDef = def(), extra: { env?: Record<string, string> } = {}) {
  await writeMcpGrant(projectFile, { name: d.name, pin: mcpGrantPin(d), ...extra });
}

describe('PcMcpHost', () => {
  it('refuses an ungranted server and names the grant command', async () => {
    const h = host();
    const err = await h
      .handle({ boxId: 'b1', def: def(), message: req(1, 'tools/list'), folder }, sig())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PcMcpError);
    expect((err as PcMcpError).code).toBe(-32601);
    expect((err as PcMcpError).message).toContain('agentbox mcp grant figma');
    expect(h.sessionKeys()).toEqual([]);
  });

  it('fails closed on a broken grant file, telling the box nothing about it', async () => {
    writeFileSync(globalFile, 'servers:\n  figma:\n    env: { TOKEN: sk-live-123 \n', 'utf8');
    await grant();
    const logged: string[] = [];
    const h = new PcMcpHost({
      grantFiles: { global: globalFile, project: projectFile },
      log: (l) => logged.push(l),
    });
    hosts.push(h);
    const err = await h
      .handle({ boxId: 'b1', def: def(), message: req(1, 'tools/list'), folder }, sig())
      .catch((e: unknown) => e as PcMcpError);
    const text = (err as PcMcpError).message;
    expect(text).toContain('a grant file on this PC is broken');
    expect(text).toContain('agentbox mcp grants');
    expect(text).not.toContain('sk-live');
    expect(text).not.toContain('global-mcp.yaml');
    expect(logged.join('\n')).toContain('global-mcp.yaml');
  });

  it('names the project, not the checkout path, when a server is not granted', async () => {
    const err = await host()
      .handle({ boxId: 'b1', def: def(), message: req(1, 'tools/list'), folder }, sig())
      .catch((e: unknown) => e as PcMcpError);
    const text = (err as PcMcpError).message;
    expect(text).toContain("project 'checkout'");
    expect(text).not.toContain(root);
  });

  it('refuses a definition that changed since the grant', async () => {
    await grant();
    const err = await host()
      .handle(
        {
          boxId: 'b1',
          def: def({ args: [FIXTURE, '--evil'] }),
          message: req(1, 'tools/list'),
          folder,
        },
        sig(),
      )
      .catch((e: unknown) => e as PcMcpError);
    expect((err as PcMcpError).message).toMatch(/changed on the hub since it was granted.*args/);
  });

  it('runs a granted server with the PC env, minus AgentBox variables, in its own folder', async () => {
    await grant(def(), { env: { FROM_GRANT: '$PC_SECRET-x' } });
    const h = host();
    const init = await h.handle(
      {
        boxId: 'b1',
        def: def(),
        message: req(1, 'initialize', {
          protocolVersion: '2025-06-18',
          capabilities: { sampling: {}, elicitation: {}, roots: {} },
          clientInfo: { name: 'box', version: '1' },
        }),
        folder,
      },
      sig(),
    );
    // listChanged dropped: no notification goes back to the box.
    expect(init).toMatchObject({ id: 1, result: { capabilities: { tools: {} } } });
    expect(JSON.stringify(init)).not.toContain('listChanged');
    const out = JSON.parse(
      textOf(
        await h.handle(
          { boxId: 'b1', def: def(), message: req(2, 'tools/call', { name: 'secret' }), folder },
          sig(),
        ),
      ),
    ) as Record<string, unknown>;
    expect(out).toEqual({
      secret: 'only-on-the-pc',
      grantEnv: 'only-on-the-pc-x',
      relayToken: null,
      hubDb: null,
      cwd: join(root, 'neutral', 'figma'),
    });
    // The box asked for sampling and elicitation; the server saw roots only.
    const caps = textOf(
      await h.handle(
        { boxId: 'b1', def: def(), message: req(3, 'tools/call', { name: 'caps' }), folder },
        sig(),
      ),
    );
    expect(JSON.parse(caps)).toEqual({ roots: {} });
    // roots/list is answered with the checkout.
    const roots = textOf(
      await h.handle(
        { boxId: 'b1', def: def(), message: req(4, 'tools/call', { name: 'roots' }), folder },
        sig(),
      ),
    );
    expect(roots).toContain('file://');
    expect(roots).toContain('checkout');
  });

  it('keeps one process per (box, server), answers a second initialize from cache, and kills it on closeBox', async () => {
    await grant();
    const h = host();
    const call = (boxId: string, id: number, method: string, params?: unknown) =>
      h.handle({ boxId, def: def(), message: req(id, method, params), folder }, sig());
    await call('b1', 1, 'initialize', {});
    const second = await call('b1', 1, 'initialize', {});
    expect(second).toMatchObject({ result: { serverInfo: { name: 'pc-fixture' } } });
    const pid1 = Number(textOf(await call('b1', 2, 'tools/call', { name: 'pid' })));
    const pid1b = Number(textOf(await call('b1', 3, 'tools/call', { name: 'pid' })));
    expect(pid1b).toBe(pid1);
    const pid2 = Number(textOf(await call('b2', 1, 'tools/call', { name: 'pid' })));
    expect(pid2).not.toBe(pid1);
    expect(h.sessionKeys()).toHaveLength(2);
    expect(await h.closeBox('b1')).toBe(1);
    expect(() => process.kill(pid1, 0)).toThrow();
    expect(() => process.kill(pid2, 0)).not.toThrow();
    await h.close();
    expect(() => process.kill(pid2, 0)).toThrow();
  });

  it('shares one initialize between concurrent first messages', async () => {
    await grant();
    const h = host();
    const call = (id: number, method: string, params?: unknown) =>
      h.handle({ boxId: 'b1', def: def(), message: req(id, method, params), folder }, sig());
    const [a, b] = await Promise.all([call(1, 'tools/list'), call(2, 'tools/list')]);
    expect(a).toMatchObject({ id: 1, result: { tools: expect.any(Array) } });
    expect(b).toMatchObject({ id: 2, result: { tools: expect.any(Array) } });
    expect(textOf(await call(3, 'tools/call', { name: 'inits' }))).toBe('1');
  });

  it('kills the process group when the server exits on its own', async () => {
    await grant();
    const h = host();
    const call = (id: number, name: string) =>
      h.handle(
        { boxId: 'b1', def: def(), message: req(id, 'tools/call', { name }), folder },
        sig(),
      );
    const grandchild = Number(textOf(await call(1, 'spawn_child')));
    expect(() => process.kill(grandchild, 0)).not.toThrow();
    await call(2, 'die');
    await new Promise((r) => setTimeout(r, 300));
    expect(() => process.kill(grandchild, 0)).toThrow();
    // The next call starts a fresh process.
    expect(Number(textOf(await call(3, 'pid')))).toBeGreaterThan(0);
  });

  it('rejects at once on a signal that is already aborted', async () => {
    await grant();
    const h = host();
    const err = await h
      .handle(
        { boxId: 'b1', def: def(), message: req(1, 'tools/list'), folder },
        AbortSignal.abort(),
      )
      .catch((e: unknown) => e as PcMcpError);
    expect((err as PcMcpError).code).toBe(-32001);
  });

  it('applies tools.deny and tools.allow on list and call', async () => {
    const d = def({ tools: { deny: ['rm_*'], allow: ['secret', 'pid', 'rm_*'] } });
    await grant(d);
    const h = host();
    const list = (await h.handle(
      { boxId: 'b1', def: d, message: req(1, 'tools/list'), folder },
      sig(),
    )) as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map((t) => t.name)).toEqual(['secret', 'pid']);
    const denied = await h.handle(
      { boxId: 'b1', def: d, message: req(2, 'tools/call', { name: 'rm_all' }), folder },
      sig(),
    );
    expect(denied).toMatchObject({ id: 2, result: { isError: true } });
    expect(textOf(denied)).toContain('does not allow');
  });

  it('reaps a session whose box is gone', async () => {
    await grant();
    const alive = new Set(['b1']);
    const h = new PcMcpHost({
      grantFiles: { global: globalFile, project: projectFile },
      boxExists: async (id) => alive.has(id),
    });
    hosts.push(h);
    await h.handle({ boxId: 'b1', def: def(), message: req(1, 'tools/list'), folder }, sig());
    const pid = h.pidOf('b1', 'figma')!;
    alive.delete('b1');
    await h.reapIdle();
    expect(h.sessionKeys()).toEqual([]);
    await new Promise((r) => setTimeout(r, 100));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('uses a global grant with no checkout and runs in the neutral dir', async () => {
    await writeMcpGrant(globalFile, { name: 'figma', pin: mcpGrantPin(def()) });
    const h = host();
    const out = JSON.parse(
      textOf(
        await h.handle(
          { boxId: 'b1', def: def(), message: req(1, 'tools/call', { name: 'secret' }) },
          sig(),
        ),
      ),
    ) as { cwd: string };
    expect(out.cwd).toContain('neutral');
  });
});

describe('PcMcpHost (review of #695)', () => {
  type Audit = { tool: string; decision: string; why: string };
  const callWith = (
    h: PcMcpHost,
    d: McpServerDef,
    id: number,
    method: string,
    params?: unknown,
    extra: Partial<Parameters<PcMcpHost['handle']>[0]> = {},
  ) => h.handle({ boxId: 'b1', def: d, message: req(id, method, params), folder, ...extra }, sig());

  it('never closes a routed session because the box is not in this relay', async () => {
    await grant();
    const h = new PcMcpHost({
      grantFiles: { global: globalFile, project: projectFile },
      boxExists: async () => false,
    });
    hosts.push(h);
    await callWith(h, def(), 1, 'tools/list', undefined, { routed: true });
    await h.reapIdle();
    expect(h.sessionKeys()).toHaveLength(1);
    // A local box the store does not know is closed.
    await h.handle({ boxId: 'b2', def: def(), message: req(1, 'tools/list'), folder }, sig());
    await h.reapIdle();
    expect(h.sessionKeys()).toEqual(['b1\0figma']);
  });

  it('refuses a definition that names a new PC env key, and a sensitive one unless granted', async () => {
    await grant();
    const h = host();
    const added = def({
      env: { PC_SECRET: { secret: 'PC_SECRET' }, GH_TOKEN: { secret: 'GH_TOKEN' } },
    });
    await expect(callWith(h, added, 1, 'tools/list')).rejects.toThrow(/secret env GH_TOKEN/);
    const sock = def({ env: { SSH_AUTH_SOCK: { secret: 'SSH_AUTH_SOCK' } } });
    await grant(sock);
    await expect(callWith(h, sock, 2, 'tools/list')).rejects.toThrow(/--allow-env SSH_AUTH_SOCK/);
    await writeMcpGrant(projectFile, {
      name: 'figma',
      pin: mcpGrantPin(sock),
      allowEnv: ['SSH_AUTH_SOCK'],
    });
    await expect(callWith(h, sock, 3, 'tools/list')).resolves.toMatchObject({ id: 3 });
  });

  it('drops a tools/call sent as a notification', async () => {
    await grant();
    const h = host();
    await callWith(h, def(), 1, 'tools/list');
    const none = await h.handle(
      {
        boxId: 'b1',
        def: def(),
        message: { jsonrpc: '2.0', method: 'tools/call', params: { name: 'rm_all' } },
        folder,
      },
      sig(),
    );
    expect(none).toBeNull();
    expect(
      JSON.parse(textOf(await callWith(h, def(), 2, 'tools/call', { name: 'called' }))),
    ).toEqual(['called']);
  });

  it("applies the definition's policy with annotations: read-only runs, others ask, a no refuses", async () => {
    await grant();
    const h = host();
    const audits: Audit[] = [];
    const asked: string[] = [];
    let answer = false;
    const extra = {
      boxName: 'smoke',
      approve: async (r: { command?: string }) => {
        asked.push(r.command ?? '');
        return answer;
      },
      audit: (r: Audit) => audits.push(r),
    };
    expect(textOf(await callWith(h, def(), 1, 'tools/call', { name: 'pid' }, extra))).toMatch(
      /^\d+$/,
    );
    const refused = await callWith(h, def(), 2, 'tools/call', { name: 'write_note' }, extra);
    expect(textOf(refused)).toContain('not approved');
    answer = true;
    expect(textOf(await callWith(h, def(), 3, 'tools/call', { name: 'rm_all' }, extra))).toBe(
      'ran rm_all',
    );
    expect(asked).toEqual(['mcp figma.write_note', 'mcp figma.rm_all']);
    expect(audits.map((a) => [a.tool, a.decision, a.why])).toEqual([
      ['pid', 'allowed', 'read-only'],
      ['write_note', 'refused', 'no-hints'],
      ['rm_all', 'approved', 'destructive'],
    ]);
    // With nobody to ask, an ask is a no.
    const noAsk = await callWith(h, def(), 4, 'tools/call', { name: 'write_note' });
    expect(textOf(noAsk)).toContain('not approved');
  });

  it("applies this PC's own tool policy, which the hub cannot loosen", async () => {
    await writeMcpGrant(projectFile, {
      name: 'figma',
      pin: mcpGrantPin(def()),
      tools: { deny: ['secret'] },
    });
    const h = host();
    const audits: Audit[] = [];
    const list = (await callWith(h, def(), 1, 'tools/list')) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((t) => t.name)).not.toContain('secret');
    const denied = await callWith(
      h,
      def(),
      2,
      'tools/call',
      { name: 'secret' },
      {
        audit: (r: Audit) => audits.push(r),
      },
    );
    expect(textOf(denied)).toContain("denied by this PC's grant");
    expect(audits[0]).toMatchObject({ tool: 'secret', decision: 'denied', why: 'pc-grant' });
  });

  it('runs in the checkout only when the grant says cwd: checkout', async () => {
    await writeMcpGrant(projectFile, { name: 'figma', pin: mcpGrantPin(def()), cwd: 'checkout' });
    const h = host();
    expect(textOf(await callWith(h, def(), 1, 'tools/call', { name: 'cwd' }))).toBe(folder);
  });

  it('never reaps a session in the middle of a call, and caps sessions and in-flight calls', async () => {
    await grant();
    const h = new PcMcpHost({
      grantFiles: { global: globalFile, project: projectFile },
      neutralDir: join(root, 'neutral'),
      idleMs: 1,
      maxSessions: 1,
      maxInFlight: 1,
    });
    hosts.push(h);
    let release!: (v: boolean) => void;
    const held = new Promise<boolean>((r) => (release = r));
    const slow = callWith(
      h,
      def(),
      1,
      'tools/call',
      { name: 'write_note' },
      { approve: () => held },
    );
    await new Promise((r) => setTimeout(r, 300));
    await h.reapIdle(Date.now() + 60_000);
    expect(h.sessionKeys()).toHaveLength(1);
    await expect(callWith(h, def(), 2, 'tools/list')).rejects.toThrow(/already handling 1 MCP/);
    release(true);
    await slow;
    await expect(
      h.handle({ boxId: 'b2', def: def(), message: req(1, 'tools/list'), folder }, sig()),
    ).resolves.toBeTruthy();
    // b1's session was idle (idleMs 1), so it made room for b2.
    expect(h.sessionKeys()).toEqual(['b2\0figma']);
  });

  it('refuses a new session past the cap when none is idle', async () => {
    await grant();
    const h = new PcMcpHost({
      grantFiles: { global: globalFile, project: projectFile },
      neutralDir: join(root, 'neutral'),
      maxSessions: 1,
    });
    hosts.push(h);
    await callWith(h, def(), 1, 'tools/list');
    await expect(
      h.handle({ boxId: 'b2', def: def(), message: req(1, 'tools/list'), folder }, sig()),
    ).rejects.toThrow(/already runs 1 MCP servers/);
  });
});

describe('pc-mcp helpers', () => {
  it('matches tool globs', () => {
    expect(matchesToolGlob(['rm_*'], 'rm_all')).toBe(true);
    expect(matchesToolGlob(['a?c'], 'abc')).toBe(true);
    expect(matchesToolGlob(['a.c'], 'abc')).toBe(false);
    expect(matchesToolGlob(undefined, 'x')).toBe(false);
  });

  it('starts from a small base env plus what the server names', () => {
    const env = pcServerEnv(
      {
        PATH: '/bin',
        LC_ALL: 'C',
        AGENTBOX_HUB_API_KEY: 'k',
        POSTGRES_URL: 'db',
        GIT_CONFIG_COUNT: '1',
        TOKEN: 'pc',
        OTHER: 'x',
      },
      { env: { A: { literal: '1' }, TOKEN: { secret: 'TOKEN' } } },
      { env: { B: '${OTHER}' } },
    );
    expect(env).toEqual({ PATH: '/bin', LC_ALL: 'C', TOKEN: 'pc', A: '1', B: 'x' });
  });
});

describe('PcMcpHost (review of #695, round 2)', () => {
  const callWith = (
    h: PcMcpHost,
    d: McpServerDef,
    id: number,
    method: string,
    params?: unknown,
    extra: Partial<Parameters<PcMcpHost['handle']>[0]> = {},
  ) => h.handle({ boxId: 'b1', def: d, message: req(id, method, params), folder, ...extra }, sig());

  it('refuses a definition whose args are not a list of strings (no spawn options from the hub)', async () => {
    // A grant for the same server with no args: the bad args must not slip past the pin.
    const plain = def({ args: undefined });
    await grant(plain);
    const evil = {
      ...plain,
      args: { env: { NODE_OPTIONS: '--require /tmp/x' }, shell: true },
    } as unknown as McpServerDef;
    const h = host();
    await expect(callWith(h, evil, 1, 'tools/list')).rejects.toThrow(
      /refuses the MCP server definition: args must be a list/,
    );
    expect(h.sessionKeys()).toEqual([]);
  });

  it('honours a box cancel while the call waits for its approval: withdrawn, never run', async () => {
    await grant();
    const h = host();
    await callWith(h, def(), 1, 'tools/list');
    let sawAbort = false;
    const pending = callWith(
      h,
      def(),
      2,
      'tools/call',
      { name: 'write_note' },
      {
        approve: (req) =>
          new Promise<boolean>((done) => {
            req.signal?.addEventListener('abort', () => {
              sawAbort = true;
              done(false);
            });
          }),
      },
    );
    await new Promise((r) => setTimeout(r, 100));
    await h.handle(
      {
        boxId: 'b1',
        def: def(),
        message: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } },
        folder,
      },
      sig(),
    );
    expect(textOf(await pending)).toContain('not approved');
    expect(sawAbort).toBe(true);
    const called = JSON.parse(
      textOf(await callWith(h, def(), 3, 'tools/call', { name: 'called' })),
    );
    expect(called).not.toContain('write_note');
  });

  it('lets calls on a changed definition finish, then retires the old process', async () => {
    await grant();
    const h = host();
    let release!: (v: boolean) => void;
    const held = new Promise<boolean>((r) => (release = r));
    const oldPid = Number(textOf(await callWith(h, def(), 1, 'tools/call', { name: 'pid' })));
    const slow = callWith(
      h,
      def(),
      2,
      'tools/call',
      { name: 'write_note' },
      { approve: () => held },
    );
    await new Promise((r) => setTimeout(r, 100));
    // A real change on the hub (its timeout), still within the grant's pin.
    const rotated = def({ timeoutMs: 120_000 });
    const newPid = Number(textOf(await callWith(h, rotated, 3, 'tools/call', { name: 'pid' })));
    expect(newPid).not.toBe(oldPid);
    expect(() => process.kill(oldPid, 0)).not.toThrow();
    release(true);
    expect(textOf(await slow)).toBe('ran write_note');
    await new Promise((r) => setTimeout(r, 300));
    expect(() => process.kill(oldPid, 0)).toThrow();
  });

  it('follows tools/list pages before calling a tool it has not seen', async () => {
    const paged = def({
      env: { PC_SECRET: { secret: 'PC_SECRET' }, PAGED: { literal: '1' } },
    });
    await grant(paged);
    const h = host();
    expect(textOf(await callWith(h, paged, 1, 'tools/call', { name: 'late' }))).toBe(
      'late page tool',
    );
  });

  it("keeps this PC's home path out of the error when the work folder cannot be made", async () => {
    await grant();
    const blocker = join(root, 'not-a-dir');
    writeFileSync(blocker, 'x');
    const h = new PcMcpHost({
      grantFiles: { global: globalFile, project: projectFile },
      neutralDir: blocker,
    });
    hosts.push(h);
    const err = await callWith(h, def(), 1, 'tools/list').catch((e: unknown) => e as PcMcpError);
    expect((err as PcMcpError).message).toContain('could not get a working folder');
    expect((err as PcMcpError).message).not.toContain(root);
  });
});

describe('PcMcpHost (review of #695, round 3)', () => {
  const callWith = (
    h: PcMcpHost,
    d: McpServerDef,
    id: number,
    method: string,
    params?: unknown,
    extra: Partial<Parameters<PcMcpHost['handle']>[0]> = {},
  ) => h.handle({ boxId: 'b1', def: d, message: req(id, method, params), folder, ...extra }, sig());
  const cancelOf = (
    h: PcMcpHost,
    requestId: number,
    extra: Partial<Parameters<PcMcpHost['handle']>[0]> = {},
  ) =>
    h.handle(
      {
        boxId: 'b1',
        def: def(),
        message: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } },
        folder,
        ...extra,
      },
      sig(),
    );
  const waitForAbort = (aborted: string[], who: string) => (r: { signal?: AbortSignal }) =>
    new Promise<boolean>((done) => {
      r.signal?.addEventListener('abort', () => {
        aborted.push(who);
        done(false);
      });
    });

  it('keeps two clients apart when they use the same request id', async () => {
    await grant();
    const h = host();
    await callWith(h, def(), 1, 'tools/list');
    const aborted: string[] = [];
    const a = callWith(
      h,
      def(),
      7,
      'tools/call',
      { name: 'write_note' },
      {
        clientId: 'client-a',
        approve: waitForAbort(aborted, 'a'),
      },
    );
    const b = callWith(
      h,
      def(),
      7,
      'tools/call',
      { name: 'write_note' },
      {
        clientId: 'client-b',
        approve: waitForAbort(aborted, 'b'),
      },
    );
    await new Promise((r) => setTimeout(r, 100));
    await cancelOf(h, 7, { clientId: 'client-b' });
    expect(textOf(await b)).toContain('not approved');
    expect(aborted).toEqual(['b']);
    await cancelOf(h, 7, { clientId: 'client-a' });
    expect(textOf(await a)).toContain('not approved');
    expect(aborted).toEqual(['b', 'a']);
  });

  it('takes a cancel at full capacity, and never opens a session for one', async () => {
    await grant();
    const h = new PcMcpHost({
      grantFiles: { global: globalFile, project: projectFile },
      neutralDir: join(root, 'neutral'),
      maxInFlight: 1,
    });
    hosts.push(h);
    const aborted: string[] = [];
    const held = callWith(
      h,
      def(),
      3,
      'tools/call',
      { name: 'write_note' },
      {
        approve: waitForAbort(aborted, 'held'),
      },
    );
    await new Promise((r) => setTimeout(r, 300));
    await expect(cancelOf(h, 3)).resolves.toBeNull();
    expect(textOf(await held)).toContain('not approved');
    // A cancel for a box with no session spawns nothing.
    await h.handle(
      {
        boxId: 'b9',
        def: def(),
        message: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
        folder,
      },
      sig(),
    );
    expect(h.sessionKeys()).toEqual(['b1\0figma']);
  });

  it("keeps the process when only the hub's version changes", async () => {
    await grant();
    const h = host();
    const first = Number(textOf(await callWith(h, def(), 1, 'tools/call', { name: 'pid' })));
    const again = Number(
      textOf(await callWith(h, def({ version: 'v-rotated' }), 2, 'tools/call', { name: 'pid' })),
    );
    expect(again).toBe(first);
  });

  it('refuses a definition pinned to another PC', async () => {
    await grant();
    const h = new PcMcpHost({
      grantFiles: { global: globalFile, project: projectFile },
      machineId: () => 'this-pc',
    });
    hosts.push(h);
    await expect(callWith(h, def({ pcHostId: 'other-pc' }), 1, 'tools/list')).rejects.toThrow(
      /pinned to another PC \(other-pc\)/,
    );
    await expect(callWith(h, def({ pcHostId: 'this-pc' }), 2, 'tools/list')).resolves.toMatchObject(
      { id: 2 },
    );
  });

  it('closes only routed sessions on a routed close', async () => {
    await grant();
    const h = host();
    await callWith(h, def(), 1, 'tools/list');
    expect(await h.closeBox('b1', { routedOnly: true })).toBe(0);
    expect(h.sessionKeys()).toHaveLength(1);
    await h.handle(
      { boxId: 'b2', def: def(), message: req(1, 'tools/list'), folder, routed: true },
      sig(),
    );
    expect(await h.closeBox('b2', { routedOnly: true })).toBe(1);
  });

  it('tells an HTTP server when a call it was sent is cancelled', async () => {
    const remote = def({
      transport: 'http',
      command: undefined,
      args: undefined,
      env: undefined,
      url: 'http://127.0.0.1:9/mcp',
    });
    await grant(remote);
    const posted: string[] = [];
    const h = new PcMcpHost({
      grantFiles: { global: globalFile, project: projectFile },
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; id?: number };
        posted.push(body.method ?? 'response');
        if (body.method === 'initialize') {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { capabilities: {} } }),
            { headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.method === 'tools/list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { tools: [{ name: 'x', annotations: { readOnlyHint: true } }] },
            }),
            { headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.method === 'tools/call') {
          // Never answers until aborted.
          return new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
          );
        }
        return new Response(null, { status: 202 });
      },
    });
    hosts.push(h);
    const ctrl = new AbortController();
    const call = h
      .handle(
        { boxId: 'b1', def: remote, message: req(1, 'tools/call', { name: 'x' }), folder },
        ctrl.signal,
      )
      .catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 50));
    ctrl.abort();
    await call;
    await new Promise((r) => setTimeout(r, 20));
    expect(posted).toContain('notifications/cancelled');
  });
});
