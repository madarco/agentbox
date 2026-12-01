// Boxes and jobs are read and acted on for the caller's organization. Box
// records are files on the hub's machine, so ownership comes from the Store
// registration (else the record, else the default organization): a second
// organization's box does not exist for anyone else, on any route.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALL_ORGANIZATIONS,
  DEFAULT_TENANT_SCOPE,
  type TenantFilter,
  type TenantScope,
} from '@agentbox/core';
import { enqueueQueueJob, MemoryStore, type RelayServerHandle } from '@agentbox/relay';
import { createBoxScope, type BoxScope } from '../app/(boxes)/lib/box-scope';
import { createJobsBackend } from '../app/(boxes)/lib/jobs';
import { handleRpc } from '../lib/orpc-handlers';
import type { HubBackend } from '../lib/boxes/backend-types';
import * as webPage from '../app/(boxes)/boxes/[id]/web/route';
import * as vncPage from '../app/(boxes)/boxes/[id]/vnc/route';
import * as jobLogs from '../app/(boxes)/api/jobs/[id]/logs/route';
import { dispatchBoxes } from './_boxes-dispatch';

vi.mock('server-only', () => ({}));

const OTHER: TenantScope = { organizationId: 'org_other', teamId: null };
const reg = (boxId: string) => ({
  boxId,
  token: `tok-${boxId}`,
  name: boxId,
  registeredAt: new Date().toISOString(),
});

let home: string;
const savedHome = process.env.HOME;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'boxes-tenant-'));
  process.env.HOME = home;
});
afterAll(() => {
  process.env.HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

describe('box ownership', () => {
  let store: MemoryStore;
  let scope: BoxScope;
  const records = [
    { id: 'mine', name: 'alpha' },
    { id: 'theirs', name: 'beta' },
    { id: 'unregistered', name: 'gamma' },
    { id: 'their-record', name: 'delta', tenant: OTHER },
  ];

  beforeEach(async () => {
    store = new MemoryStore();
    await store.registerBox(reg('mine'));
    await store.registerBox(reg('theirs'), OTHER);
    scope = createBoxScope({
      store,
      record: async (ref) => records.find((r) => r.id === ref || r.name === ref),
    });
  });

  const visible = async (filter: TenantFilter) => [...(await scope.visible(records, filter))];

  it('follows the registration, then the record, then the default organization', async () => {
    expect(await visible(DEFAULT_TENANT_SCOPE)).toEqual(['mine', 'unregistered']);
    expect(await visible(OTHER)).toEqual(['theirs', 'their-record']);
    expect(await visible(ALL_ORGANIZATIONS)).toEqual(records.map((r) => r.id));
    for (const { id } of records) {
      expect(await scope.owns(id, OTHER), id).toBe(['theirs', 'their-record'].includes(id));
      expect(await scope.owns(id, DEFAULT_TENANT_SCOPE), id).toBe(
        ['mine', 'unregistered'].includes(id),
      );
    }
    expect(await scope.owns('never-heard-of', DEFAULT_TENANT_SCOPE)).toBe(true);
    expect(await scope.owns('never-heard-of', OTHER)).toBe(false);
  });

  it('reads a box named as the CLI names it, not only by id', async () => {
    expect(await scope.owns('beta', DEFAULT_TENANT_SCOPE)).toBe(false);
    expect(await scope.owns('beta', OTHER)).toBe(true);
  });

  it('keeps another organization out when the store cannot answer', async () => {
    const down = createBoxScope({
      store: {
        listBoxes: () => Promise.reject(new Error('down')),
        boxTenant: () => Promise.reject(new Error('down')),
      },
      record: async (ref) => records.find((r) => r.id === ref),
    });
    expect([...(await down.visible(records, OTHER))]).toEqual(['their-record']);
    expect(await down.owns('their-record', DEFAULT_TENANT_SCOPE)).toBe(false);
    expect(await down.owns('unregistered', DEFAULT_TENANT_SCOPE)).toBe(true);
    // Known only by its registration: nobody's until the store answers.
    expect(await down.owns('registered-only', DEFAULT_TENANT_SCOPE)).toBe(false);
  });
});

describe('create jobs', () => {
  it("shows an organization its own, and a job's box follows it", async () => {
    const store = new MemoryStore();
    const jobs = createJobsBackend({ handle: { store } as unknown as RelayServerHandle });
    const local = async (tenant?: TenantScope) => {
      const { job } = await enqueueQueueJob({
        agent: 'claude-code',
        boxName: 'x',
        providerName: 'docker',
        prompt: '',
        agentArgs: [],
        createOpts: { workspace: home, ...(tenant ? { tenant } : {}) },
      });
      return job.id;
    };
    const mine = await local();
    const theirs = await local(OTHER);
    const plane = (id: string) => ({
      id,
      status: 'queued' as const,
      request: { repoUrl: 'https://github.com/o/r', provider: 'hetzner' },
      createdAt: new Date().toISOString(),
    });
    await store.enqueueCreateJob(plane('plane-mine'));
    await store.enqueueCreateJob(plane('plane-theirs'), OTHER);

    const ids = async (f?: TenantFilter) => (await jobs.listJobs(f)).map((j) => j.id).sort();
    expect(await ids()).toEqual([mine, 'plane-mine'].sort());
    expect(await ids(OTHER)).toEqual([theirs, 'plane-theirs'].sort());
    expect(await ids(ALL_ORGANIZATIONS)).toHaveLength(4);
    expect(await jobs.getJob(theirs)).toBeNull();
    expect(await jobs.getJob('plane-theirs')).toBeNull();
    expect((await jobs.getJob(theirs, OTHER))?.id).toBe(theirs);
    expect(await jobs.submitLoginCode(theirs, 'code')).toEqual({
      ok: false,
      error: `job not found: ${theirs}`,
    });
    // The synthetic row of a create still in flight belongs to who asked for it.
    const scope = createBoxScope({ store });
    expect(await scope.owns(`job:${theirs}`, DEFAULT_TENANT_SCOPE)).toBe(false);
    expect(await scope.owns(`job:${theirs}`, OTHER)).toBe(true);
    expect(await scope.owns(`job:${mine}`, DEFAULT_TENANT_SCOPE)).toBe(true);
  });
});

describe('every route of a box', () => {
  let called: string[];
  let tenants: unknown[];

  beforeEach(async () => {
    const store = new MemoryStore();
    await store.registerBox(reg('mine'));
    await store.registerBox(reg('theirs'), OTHER);
    const scope = createBoxScope({ store, record: async () => undefined });
    called = [];
    tenants = [];
    globalThis.__AGENTBOX_HUB_BACKEND = new Proxy({} as HubBackend, {
      get(_t, name) {
        if (name === 'boxInOrganization') return scope.owns;
        if (typeof name !== 'string' || name === 'then') return undefined;
        return async (...args: unknown[]) => {
          if (name === 'getData') {
            tenants.push((args[0] as { tenant?: unknown }).tenant);
            return { projects: [], workspaces: [], boxes: [], approvals: [], providers: [] };
          }
          if (name === 'getJob') {
            tenants.push(args[1]);
            return null;
          }
          if (name === 'listJobs') {
            tenants.push(args[0]);
            return [];
          }
          if (name === 'create') tenants.push(args[2]);
          called.push(name);
          return { ok: false, error: 'called' };
        };
      },
    });
    globalThis.__AGENTBOX_HUB_PROMPTS = {
      subscribe: () => {
        called.push('subscribe');
        return () => {};
      },
      backlog: () => ({ prompts: [], notices: [] }),
    } as unknown as typeof globalThis.__AGENTBOX_HUB_PROMPTS;
    globalThis.__AGENTBOX_HUB_CUSTODY = {
      get: async () => {
        called.push('custody');
        return null;
      },
      list: async () => [],
    } as unknown as typeof globalThis.__AGENTBOX_HUB_CUSTODY;
  });
  afterEach(() => {
    globalThis.__AGENTBOX_HUB_BACKEND = undefined;
    globalThis.__AGENTBOX_HUB_PROMPTS = undefined;
    globalThis.__AGENTBOX_HUB_CUSTODY = undefined;
  });

  const headers = (tenant: TenantScope) => ({
    'content-type': 'application/json',
    'x-agentbox-actor': 'session',
    'x-agentbox-organization': tenant.organizationId,
    'x-agentbox-role': 'owner',
  });
  const send = (path: string, tenant: TenantScope, body?: unknown) =>
    dispatchBoxes(
      new Request(`http://hub.test/api/v1${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: headers(tenant),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  const GETS = ['', '/agent', '/branches', '/git', '/vnc', '/web', '/skills', '/stream'];
  const POSTS: [string, object][] = [
    ...['start', 'pause', 'resume', 'stop', 'destroy', 'screen'].map(
      (a) => [`/${a}`, {}] as [string, object],
    ),
    ['/account', { account: 'x' }],
    ['/agent', { agent: 'x' }],
    ['/backup', {}],
    ['/checkpoint', {}],
    ['/clone', {}],
    ['/git/checkout', { branch: 'x' }],
    ['/git/branch', { name: 'x' }],
    ['/git/pull', {}],
    ['/git/push', {}],
    ['/git/push-host', {}],
    ['/open', { app: 'vscode' }],
    ['/rename', { displayName: 'x' }],
    ['/services/restart', {}],
    ['/skills/sync', {}],
    ['/upload', {}],
  ];

  it("answers 404 for another organization's box, and reaches nothing", async () => {
    for (const path of [...GETS, '/logs?service=web', '/logs?daemon=1&follow=1']) {
      const res = await send(`/boxes/theirs${path}`, DEFAULT_TENANT_SCOPE);
      expect(res.status, `GET ${path}`).toBe(404);
    }
    for (const [path, body] of POSTS) {
      const res = await send(`/boxes/theirs${path}`, DEFAULT_TENANT_SCOPE, body);
      expect(res.status, `POST ${path}`).toBe(404);
    }
    expect(await (await send('/boxes/theirs/services', DEFAULT_TENANT_SCOPE)).json()).toMatchObject(
      { source: 'unavailable', services: [] },
    );
    // And the mirror: the default organization's box is not the other's.
    expect((await send('/boxes/mine/stop', OTHER, {})).status).toBe(404);
    expect(called).toEqual([]);
  });

  it('reaches the box of its own organization', async () => {
    expect((await send('/boxes/theirs/stop', OTHER, {})).status).toBe(409);
    expect((await send('/boxes/mine/stop', DEFAULT_TENANT_SCOPE, {})).status).toBe(409);
    expect(called).toEqual(['stop', 'stop']);
  });

  it('the same over RPC, and on the page routes', async () => {
    const rpc = await handleRpc(
      new Request('http://hub.test/api/rpc/boxes/action', {
        method: 'POST',
        headers: headers(DEFAULT_TENANT_SCOPE),
        body: JSON.stringify({ json: { params: { id: 'theirs', action: 'destroy' } } }),
      }),
    );
    expect(rpc.status).toBe(404);
    for (const page of [webPage, vncPage]) {
      const res = await page.GET(
        new Request('http://hub.test/boxes/theirs/web', { headers: headers(DEFAULT_TENANT_SCOPE) }),
        { params: Promise.resolve({ id: 'theirs' }) },
      );
      expect(res.status).toBe(404);
    }
    expect(called).toEqual([]);
  });

  it('an RPC call with no input, or with numbers where a URL has digits, answers as REST', async () => {
    const rpc = (procedure: string, body?: string) =>
      handleRpc(
        new Request(`http://hub.test/api/rpc/boxes/${procedure}`, {
          method: 'POST',
          headers: headers(DEFAULT_TENANT_SCOPE),
          ...(body === undefined ? {} : { body }),
        }),
      );
    expect((await rpc('list')).status).toBe(200);
    expect((await rpc('create')).status).toBe(400);
    expect((await rpc('get', '{"json":{}}')).status).toBe(400);
    const ttl = JSON.stringify({ json: { params: { id: 'mine' }, query: { ttl: 999999 } } });
    expect((await rpc('vnc', ttl)).status).toBe(400);
    expect((await send('/boxes/mine/vnc?ttl=999999', DEFAULT_TENANT_SCOPE)).status).toBe(400);
  });

  it('a bracketed query key is another key, not part of the plain one', async () => {
    const res = await send('/boxes?ref=zz&ref[]=b', DEFAULT_TENANT_SCOPE);
    expect(await res.json()).toEqual({ boxes: [] });
    expect((await send('/boxes?live[]=1', DEFAULT_TENANT_SCOPE)).status).toBe(200);
  });

  it("passes the caller's scope to every list, job read and create", async () => {
    const tenant = { organizationId: 'org_other', teamId: null };
    await send('/boxes', OTHER);
    await send('/boxes?ref=x', OTHER);
    await send('/boxes/x', OTHER);
    await send('/jobs', OTHER);
    await send('/jobs/j', OTHER);
    await send('/boxes', OTHER, { projectId: 'p', agent: 'claude' });
    expect(tenants).toEqual(Array.from({ length: 6 }, () => tenant));
    tenants.length = 0;
    await send('/jobs/j/logs', OTHER);
    await jobLogs.GET(new Request('http://hub.test/', { headers: headers(OTHER) }), {
      params: Promise.resolve({ id: 'j' }),
    });
    expect(tenants).toEqual([expect.objectContaining(tenant), expect.objectContaining(tenant)]);
  });
});
