import { describe, expect, it } from 'vitest';
import { handleRelayRequest, type ControlPlaneDeps } from '../src/core/handler.js';
import { GitHubAppLeaser, type GitHubAppConfig } from '../src/github-app.js';
import { MemoryStore } from '../src/store/memory-store.js';
import { generateKeyPairSync } from 'node:crypto';

const ADMIN = 'admin-secret';

function deps(store: MemoryStore, leaser: ControlPlaneDeps['leaser'] = null): ControlPlaneDeps {
  return { store, leaser, adminToken: ADMIN };
}

function req(
  method: string,
  path: string,
  init: { bearer?: string; body?: unknown; query?: string } = {},
) {
  return {
    method,
    path,
    query: new URLSearchParams(init.query ?? ''),
    bearer: init.bearer ?? '',
    bodyText: init.body !== undefined ? JSON.stringify(init.body) : '',
  };
}

async function registerBox(store: MemoryStore, over: Record<string, unknown> = {}): Promise<void> {
  await store.registerBox({
    boxId: 'b1',
    token: 't1',
    name: 'box-one',
    registeredAt: new Date().toISOString(),
    originUrl: 'https://github.com/acme/widgets.git',
    ...over,
  });
}

// A leaser whose fetch is fully mocked — no network.
function fakeLeaser(): GitHubAppLeaser {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const cfg: GitHubAppConfig = {
    appId: '1',
    privateKeyPem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
  };
  const fetchImpl = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith('/installation')) return new Response(JSON.stringify({ id: 7 }), { status: 200 });
    return new Response(
      JSON.stringify({ token: 'ghs_x', expires_at: new Date(Date.now() + 3.6e6).toISOString() }),
      { status: 201 },
    );
  }) as unknown as typeof fetch;
  return new GitHubAppLeaser(cfg, { fetchImpl });
}

describe('hosted control-plane handler', () => {
  it('healthz needs no auth', async () => {
    const r = await handleRelayRequest(req('GET', '/healthz'), deps(new MemoryStore()));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, controlPlane: true });
  });

  it('with no admin token, fails closed gracefully (503, not 500)', async () => {
    const store = new MemoryStore();
    const noAdmin: ControlPlaneDeps = { store, leaser: null, adminToken: '' };
    const r = await handleRelayRequest(req('GET', '/admin/registry', { bearer: 'anything' }), noAdmin);
    expect(r.status).toBe(503);
    expect((r.body as { error: string }).error).toMatch(/not configured/i);
  });

  it('gates /admin on the admin bearer', async () => {
    const store = new MemoryStore();
    expect((await handleRelayRequest(req('GET', '/admin/registry'), deps(store))).status).toBe(401);
    const good = await handleRelayRequest(req('GET', '/admin/registry', { bearer: ADMIN }), deps(store));
    expect(good.status).toBe(200);
  });

  it('rejects host-local RPCs (no host on the plane)', async () => {
    const store = new MemoryStore();
    await registerBox(store);
    const r = await handleRelayRequest(
      req('POST', '/rpc', { bearer: 't1', body: { method: 'checkpoint.create' } }),
      deps(store),
    );
    expect(r.status).toBe(501);
    expect((r.body as { stderr: string }).stderr).toMatch(/not available on the hosted control plane/);
  });

  it('git.lease-token on an agentbox/* branch leases without approval', async () => {
    const store = new MemoryStore();
    await registerBox(store, {
      worktrees: [{ containerPath: '/workspace', hostMainRepo: '/r', branch: 'agentbox/box-one' }],
    });
    const r = await handleRelayRequest(
      req('POST', '/rpc', { bearer: 't1', body: { method: 'git.lease-token', params: { path: '/workspace' } } }),
      deps(store, fakeLeaser()),
    );
    expect(r.status).toBe(200);
    const lease = JSON.parse((r.body as { stdout: string }).stdout) as { token: string; remoteUrl: string };
    expect(lease.token).toBe('ghs_x');
    expect(lease.remoteUrl).toContain('x-access-token:ghs_x@github.com/acme/widgets');
  });

  it('git.lease-token on a non-agentbox branch parks for approval, then leases on poll', async () => {
    const store = new MemoryStore();
    await registerBox(store, {
      worktrees: [{ containerPath: '/workspace', hostMainRepo: '/r', branch: 'main' }],
    });
    const d = deps(store, fakeLeaser());
    const parked = await handleRelayRequest(
      req('POST', '/rpc', { bearer: 't1', body: { method: 'git.lease-token', params: { path: '/workspace' } } }),
      d,
    );
    expect(parked.status).toBe(202);
    const promptId = (parked.body as { promptId: string }).promptId;

    // Surfaces to an approver, who answers yes.
    const listed = await handleRelayRequest(req('GET', '/admin/prompts', { bearer: ADMIN, query: 'boxId=b1' }), d);
    expect((listed.body as { prompts: unknown[] }).prompts).toHaveLength(1);
    await handleRelayRequest(
      req('POST', '/admin/prompts/answer', { bearer: ADMIN, body: { id: promptId, answer: 'y' } }),
      d,
    );

    const done = await handleRelayRequest(req('GET', `/rpc/status/${promptId}`, { bearer: 't1' }), d);
    const result = (done.body as { status: string; result: { exitCode: number; stdout: string } });
    expect(result.status).toBe('done');
    expect(result.result.exitCode).toBe(0);
    expect(JSON.parse(result.result.stdout).token).toBe('ghs_x');
  });

  it('denied lease returns exit 10', async () => {
    const store = new MemoryStore();
    await registerBox(store, {
      worktrees: [{ containerPath: '/workspace', hostMainRepo: '/r', branch: 'main' }],
    });
    const d = deps(store, fakeLeaser());
    const parked = await handleRelayRequest(
      req('POST', '/rpc', { bearer: 't1', body: { method: 'git.lease-token', params: {} } }),
      d,
    );
    const promptId = (parked.body as { promptId: string }).promptId;
    await handleRelayRequest(
      req('POST', '/admin/prompts/answer', { bearer: ADMIN, body: { id: promptId, answer: 'n' } }),
      d,
    );
    const done = await handleRelayRequest(req('GET', `/rpc/status/${promptId}`, { bearer: 't1' }), d);
    expect((done.body as { result: { exitCode: number } }).result.exitCode).toBe(10);
  });

  it('register-box + events + status round-trip', async () => {
    const store = new MemoryStore();
    const d = deps(store);
    expect(
      (
        await handleRelayRequest(
          req('POST', '/admin/register-box', {
            bearer: ADMIN,
            body: { boxId: 'b1', token: 't1', name: 'box-one', kind: 'cloud' },
          }),
          d,
        )
      ).status,
    ).toBe(204);
    expect((await handleRelayRequest(req('POST', '/events', { bearer: 't1', body: { type: 'hello' } }), d)).status).toBe(202);
    const events = await handleRelayRequest(req('GET', '/admin/events', { bearer: ADMIN }), d);
    expect((events.body as { events: unknown[] }).events).toHaveLength(1);
  });

  it('reports App install status; 503 without a leaser', async () => {
    const store = new MemoryStore();
    const installed = await handleRelayRequest(
      req('GET', '/admin/app/repo-installed', { bearer: ADMIN, query: 'owner=acme&repo=widgets' }),
      deps(store, fakeLeaser()),
    );
    expect(installed.status).toBe(200);
    expect((installed.body as { installed: boolean }).installed).toBe(true);

    const noLeaser = await handleRelayRequest(
      req('GET', '/admin/app/repo-installed', { bearer: ADMIN, query: 'owner=acme&repo=widgets' }),
      deps(store),
    );
    expect(noLeaser.status).toBe(503);

    const noParams = await handleRelayRequest(
      req('GET', '/admin/app/repo-installed', { bearer: ADMIN }),
      deps(store, fakeLeaser()),
    );
    expect(noParams.status).toBe(400);
  });

  it('remote box creation enqueues a job (202); bad body is 400', async () => {
    const store = new MemoryStore();
    const bad = await handleRelayRequest(req('POST', '/remote/boxes', { bearer: ADMIN, body: {} }), deps(store));
    expect(bad.status).toBe(400);
    const good = await handleRelayRequest(
      req('POST', '/remote/boxes', {
        bearer: ADMIN,
        body: { repoUrl: 'https://github.com/acme/widgets.git', provider: 'e2b' },
      }),
      deps(store),
    );
    expect(good.status).toBe(202);
    expect(typeof (good.body as { jobId: string }).jobId).toBe('string');
  });

  it('createProviders gates which providers a plane can create', async () => {
    const store = new MemoryStore();
    const gated: ControlPlaneDeps = {
      store,
      leaser: null,
      adminToken: ADMIN,
      createProviders: ['e2b', 'vercel', 'daytona'],
    };
    const refused = await handleRelayRequest(
      req('POST', '/remote/boxes', {
        bearer: ADMIN,
        body: { repoUrl: 'https://github.com/acme/widgets.git', provider: 'hetzner' },
      }),
      gated,
    );
    expect(refused.status).toBe(400);
    expect((refused.body as { error: string }).error).toMatch(/not supported by this control plane/);

    const allowed = await handleRelayRequest(
      req('POST', '/remote/boxes', {
        bearer: ADMIN,
        body: { repoUrl: 'https://github.com/acme/widgets.git', provider: 'e2b' },
      }),
      gated,
    );
    expect(allowed.status).toBe(202);
  });
});

describe('a box of another organization', () => {
  const OTHER = { organizationId: 'org_other', teamId: 'team_x' };
  const status = { schema: 1, agents: {} };

  it('registers there, keeps it, and its token still authenticates', async () => {
    const store = new MemoryStore();
    const body = { boxId: 'b9', token: 't9', name: 'nine', tenant: OTHER };
    const post = (b: object) =>
      handleRelayRequest(req('POST', '/admin/register-box', { bearer: ADMIN, body: b }), deps(store));
    expect((await post(body)).status).toBe(204);
    // A re-register that does not say (an older client) moves nothing.
    expect((await post({ ...body, tenant: undefined, token: 't9b' })).status).toBe(204);
    expect(await store.getBox('b9')).toBeUndefined();
    expect((await store.getBox('b9', OTHER))?.token).toBe('t9b');
    expect(await store.boxTenant('b9')).toEqual(OTHER);

    const r = await handleRelayRequest(
      req('POST', '/events', { bearer: 't9b', body: { type: 'x', payload: 1 } }),
      deps(store),
    );
    expect(r.status).toBe(202);
    expect(await store.listEvents(0)).toEqual([]);
    expect((await store.listEvents(0, 'b9', OTHER)).map((e) => e.type)).toEqual(['x']);
  });

  it('parks its approvals under its organization; the admin answers them', async () => {
    const store = new MemoryStore();
    await store.registerBox(
      {
        boxId: 'b9',
        token: 't9',
        name: 'nine',
        registeredAt: new Date().toISOString(),
        originUrl: 'https://github.com/acme/widgets.git',
      },
      OTHER,
    );
    const d = deps(store, fakeLeaser());
    const asked = await handleRelayRequest(
      req('POST', '/rpc', {
        bearer: 't9',
        body: { method: 'git.lease-token', params: { branch: 'main' } },
      }),
      d,
    );
    expect(asked.status).toBe(202);
    const { promptId } = asked.body as { promptId: string };
    expect(await store.getPrompt(promptId)).toBeNull();
    expect((await store.getPrompt(promptId, OTHER))?.boxId).toBe('b9');

    const answered = await handleRelayRequest(
      req('POST', '/admin/prompts/answer', { bearer: ADMIN, body: { id: promptId, answer: 'y' } }),
      d,
    );
    expect(answered.status).toBe(204);
    const done = await handleRelayRequest(
      req('GET', `/rpc/status/${promptId}`, { bearer: 't9' }),
      d,
    );
    expect(done.body).toMatchObject({ status: 'done', result: { exitCode: 0 } });
  });

  it('is forgotten, with its status, by the admin', async () => {
    const store = new MemoryStore();
    await store.registerBox(
      { boxId: 'b9', token: 't9', name: 'nine', registeredAt: new Date().toISOString() },
      OTHER,
    );
    await store.setStatus('b9', 'nine', undefined, status as never, OTHER);
    await handleRelayRequest(
      req('POST', '/admin/forget-box', { bearer: ADMIN, body: { boxId: 'b9' } }),
      deps(store),
    );
    expect(await store.getBox('b9', OTHER)).toBeUndefined();
    expect(await store.getStatus('b9', OTHER)).toBeUndefined();
  });
});
