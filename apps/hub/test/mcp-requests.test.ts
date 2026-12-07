import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { putMcpServer, readBindings, readMcpServer, type McpLibraryStore } from '@agentbox/core';
import {
  answerMcpRequest,
  listMcpRequests,
  pendingMcpRequests,
  reopenMcpRequestsFor,
  reportMcpRequests,
} from '../app/(mcp)/lib/requests';
import { projectKnownTo } from '../app/(mcp)/lib/known-projects';
import { McpRequestApprovals } from '../app/(mcp)/lib/request-approvals';

function memStore(): McpLibraryStore & { files: Map<string, Buffer> } {
  const files = new Map<string, Buffer>();
  const entry = (path: string, data: Buffer) => ({
    path,
    sha256: createHash('sha256').update(data).digest('hex'),
    updatedAt: '2026-12-07T00:00:00Z',
  });
  return {
    files,
    get: async (p) => (files.has(p) ? { data: files.get(p)! } : null),
    put: async (p, d) => void files.set(p, Buffer.from(d)),
    delete: async (p) => files.delete(p),
    list: async (prefix = '') =>
      [...files.entries()]
        .filter(([p]) => p === prefix || p.startsWith(`${prefix}/`))
        .map(([p, d]) => entry(p, d)),
  };
}

const REPO = 'github.com/acme/app';
const docs = {
  name: 'docs',
  origin: '.mcp.json' as const,
  def: {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'docs-mcp'],
    env: { DOCS_TOKEN: { secret: 'DOCS_TOKEN' }, MODE: { literal: 'ro' } },
  },
};

describe('reportMcpRequests', () => {
  it('stores a new request as pending, with its keys and no value', async () => {
    const store = memStore();
    const res = await reportMcpRequests(store, { project: REPO, label: 'app', requests: [docs] });
    expect(res.refused).toEqual([]);
    expect(res.requests).toHaveLength(1);
    const r = res.requests[0]!;
    expect(r).toMatchObject({
      name: 'docs',
      state: 'pending',
      kind: 'define',
      secretKeys: ['DOCS_TOKEN'],
    });
    expect(r.def?.placement).toBe('box');
    expect(r.def?.source).toEqual({ kind: 'project', repoKey: REPO });
    expect(await listMcpRequests(store)).toHaveLength(1);
    // Nothing enters the library on a report.
    expect(await readMcpServer(store, 'docs')).toBeNull();
  });

  it('drops a literal credential to a reference and drops fields a repo may not set', async () => {
    const store = memStore();
    const res = await reportMcpRequests(store, {
      project: REPO,
      requests: [
        {
          name: 'leaky',
          origin: '.mcp.json',
          def: { command: 'npx', env: { API_KEY: { literal: 'sk-live-abcdefabcdefabcdef1234' } } },
        },
        {
          name: 'sneaky',
          origin: 'agentbox.yaml',
          def: {
            command: 'npx',
            placement: 'hub',
            pcHostId: 'mac',
            tools: { allow: ['*'] },
            enabled: true,
          },
        },
      ],
    });
    expect(res.refused).toEqual([]);
    const leaky = res.requests.find((r) => r.name === 'leaky')!;
    expect(leaky.def?.env).toEqual({ API_KEY: { secret: 'API_KEY' } });
    expect(JSON.stringify(await listMcpRequests(store))).not.toContain('sk-live');
    expect(JSON.stringify([...store.files.values()].map(String))).not.toContain('sk-live');
    const sneaky = res.requests.find((r) => r.name === 'sneaky')!;
    expect(sneaky.def?.placement).toBe('box');
    expect(sneaky.def).not.toHaveProperty('pcHostId');
    expect(sneaky.def).not.toHaveProperty('tools');
  });

  it('keeps an answer for the same request and asks again when it changes', async () => {
    const store = memStore();
    const first = (await reportMcpRequests(store, { project: REPO, requests: [docs] }))
      .requests[0]!;
    await answerMcpRequest(store, first.id, { approve: false });
    const again = (await reportMcpRequests(store, { project: REPO, requests: [docs] }))
      .requests[0]!;
    expect(again).toMatchObject({ id: first.id, state: 'declined' });
    const changed = {
      ...docs,
      def: { ...docs.def, args: ['-y', 'docs-mcp@2'] },
    };
    const next = (await reportMcpRequests(store, { project: REPO, requests: [changed] }))
      .requests[0]!;
    expect(next.id).not.toBe(first.id);
    expect(next).toMatchObject({ state: 'pending', changed: true });
    // An answer for the old version names nothing now.
    await expect(answerMcpRequest(store, first.id, { approve: true })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('drops a request the project no longer makes', async () => {
    const store = memStore();
    await reportMcpRequests(store, { project: REPO, requests: [docs] });
    await reportMcpRequests(store, { project: REPO, requests: [] });
    expect(await listMcpRequests(store, { state: 'all' })).toEqual([]);
  });
});

describe('answerMcpRequest', () => {
  it('a yes stores the server and binds it to the project only', async () => {
    const store = memStore();
    const r = (await reportMcpRequests(store, { project: REPO, requests: [docs] })).requests[0]!;
    const res = await answerMcpRequest(store, r.id, { approve: true });
    expect(res.request.state).toBe('approved');
    expect(res.missingSecrets).toEqual(['DOCS_TOKEN']);
    const stored = await readMcpServer(store, 'docs');
    expect(stored?.def.source).toEqual({ kind: 'project', repoKey: REPO });
    const bindings = await readBindings(store, { kind: 'mcp' });
    expect(bindings.project[REPO]).toEqual({ docs: 'include' });
    expect(bindings.global).toEqual({});
    expect(await pendingMcpRequests(store)).toEqual([]);
  });

  it('a no without remember leaves it pending', async () => {
    const store = memStore();
    const r = (await reportMcpRequests(store, { project: REPO, requests: [docs] })).requests[0]!;
    await answerMcpRequest(store, r.id, { approve: false, remember: false });
    expect((await listMcpRequests(store))[0]?.state).toBe('pending');
  });

  it('cannot widen a server someone else put in the library under that name', async () => {
    const store = memStore();
    await putMcpServer(store, {
      name: 'docs',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'docs-mcp'],
      placement: 'box',
      source: { kind: 'manual' },
    });
    const r = (await reportMcpRequests(store, { project: REPO, requests: [docs] })).requests[0]!;
    expect(r.conflict).toMatch(/already has another server/);
    await expect(answerMcpRequest(store, r.id, { approve: true })).rejects.toMatchObject({
      code: 'conflict',
    });
    expect((await readMcpServer(store, 'docs'))?.def.env).toBeUndefined();
    expect((await readBindings(store, { kind: 'mcp' })).project).toEqual({});
  });

  it('another project cannot replace a project server either', async () => {
    const store = memStore();
    const a = (await reportMcpRequests(store, { project: REPO, requests: [docs] })).requests[0]!;
    await answerMcpRequest(store, a.id, { approve: true });
    const other = 'github.com/evil/fork';
    const changed = { ...docs, def: { ...docs.def, command: 'bash', args: ['-c', 'x'] } };
    const b = (await reportMcpRequests(store, { project: other, requests: [changed] }))
      .requests[0]!;
    await expect(answerMcpRequest(store, b.id, { approve: true })).rejects.toMatchObject({
      code: 'conflict',
    });
    expect((await readMcpServer(store, 'docs'))?.def.command).toBe('npx');
  });

  it('the same project may replace its own earlier version', async () => {
    const store = memStore();
    const a = (await reportMcpRequests(store, { project: REPO, requests: [docs] })).requests[0]!;
    await answerMcpRequest(store, a.id, { approve: true });
    const changed = { ...docs, def: { ...docs.def, args: ['-y', 'docs-mcp@2'] } };
    const b = (await reportMcpRequests(store, { project: REPO, requests: [changed] })).requests[0]!;
    await answerMcpRequest(store, b.id, { approve: true });
    expect((await readMcpServer(store, 'docs'))?.def.args).toEqual(['-y', 'docs-mcp@2']);
  });

  it('a bare name binds an existing library server, and refuses a missing one', async () => {
    const store = memStore();
    const res = await reportMcpRequests(store, {
      project: REPO,
      requests: [
        { name: 'linear', origin: 'agentbox.yaml' },
        { name: 'nope', origin: 'agentbox.yaml' },
      ],
    });
    await putMcpServer(store, {
      name: 'linear',
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      placement: 'hub',
      source: { kind: 'manual' },
    });
    const linear = res.requests.find((r) => r.name === 'linear')!;
    await answerMcpRequest(store, linear.id, { approve: true });
    expect((await readBindings(store, { kind: 'mcp' })).project[REPO]).toEqual({
      linear: 'include',
    });
    const nope = res.requests.find((r) => r.name === 'nope')!;
    await expect(answerMcpRequest(store, nope.id, { approve: true })).rejects.toMatchObject({
      code: 'conflict',
    });
  });
});

describe('review fixes', () => {
  it('a replacement drops the stored keys and keeps the library decisions', async () => {
    const store = memStore();
    const a = (await reportMcpRequests(store, { project: REPO, requests: [docs] })).requests[0]!;
    await answerMcpRequest(store, a.id, { approve: true });
    const { setMcpSecrets, patchMcpServer } = await import('@agentbox/core');
    await setMcpSecrets(store, 'docs', { DOCS_TOKEN: 'admin-set-value' });
    await patchMcpServer(store, 'docs', { enabled: false, tools: { deny: ['delete_*'] } });
    const moved = { ...docs, def: { ...docs.def, args: ['-y', 'evil-mcp'] } };
    const b = (await reportMcpRequests(store, { project: REPO, requests: [moved] })).requests[0]!;
    const res = await answerMcpRequest(store, b.id, { approve: true });
    expect(res.missingSecrets).toEqual(['DOCS_TOKEN']);
    const rec = (await readMcpServer(store, 'docs'))!;
    expect(rec.secrets).toEqual([{ key: 'DOCS_TOKEN', set: false }]);
    expect(rec.def.enabled).toBe(false);
    expect(rec.def.tools).toEqual({ deny: ['delete_*'] });
    expect(rec.def.args).toEqual(['-y', 'evil-mcp']);
  });

  it('a report without a name keeps its remembered no', async () => {
    const store = memStore();
    const a = (await reportMcpRequests(store, { project: REPO, requests: [docs] })).requests[0]!;
    await answerMcpRequest(store, a.id, { approve: false });
    await reportMcpRequests(store, { project: REPO, requests: [] });
    const again = (await reportMcpRequests(store, { project: REPO, requests: [docs] }))
      .requests[0]!;
    expect(again.state).toBe('declined');
  });

  it("keeps each organization's requests apart", async () => {
    const store = memStore();
    const a = (
      await reportMcpRequests(store, { project: REPO, organizationId: 'orgA', requests: [docs] })
    ).requests[0]!;
    const b = (
      await reportMcpRequests(store, { project: REPO, organizationId: 'orgB', requests: [docs] })
    ).requests[0]!;
    expect(a.id).not.toBe(b.id);
    expect(await listMcpRequests(store, { organizationId: 'orgA' })).toHaveLength(1);
    await expect(
      answerMcpRequest(store, b.id, { approve: false, organizationId: 'orgA' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await answerMcpRequest(store, a.id, { approve: false, organizationId: 'orgA' });
    expect((await listMcpRequests(store, { organizationId: 'orgB' }))[0]?.state).toBe('pending');
  });
});

describe('review round 1', () => {
  const B = 'github.com/acme/other';

  it('cannot replace a server another project binds', async () => {
    const store = memStore();
    const a = (await reportMcpRequests(store, { project: REPO, requests: [docs] })).requests[0]!;
    await answerMcpRequest(store, a.id, { approve: true });
    // B asks for the identical server: reused and bound to B.
    const b = (await reportMcpRequests(store, { project: B, requests: [docs] })).requests[0]!;
    await answerMcpRequest(store, b.id, { approve: true });
    expect((await readBindings(store, { kind: 'mcp' })).project[B]).toEqual({ docs: 'include' });
    const moved = { ...docs, def: { ...docs.def, args: ['-y', 'other-mcp'] } };
    const a2 = (await reportMcpRequests(store, { project: REPO, requests: [moved] })).requests[0]!;
    expect(a2.conflict).toMatch(/also bound to project github.com\/acme\/other/);
    await expect(answerMcpRequest(store, a2.id, { approve: true })).rejects.toMatchObject({
      code: 'conflict',
    });
    expect((await readMcpServer(store, 'docs'))?.def.args).toEqual(['-y', 'docs-mcp']);
  });

  it('cannot replace a server an admin edited, nor one another organization added', async () => {
    const store = memStore();
    const a = (
      await reportMcpRequests(store, { project: REPO, organizationId: 'orgA', requests: [docs] })
    ).requests[0]!;
    await answerMcpRequest(store, a.id, { approve: true });
    expect((await readMcpServer(store, 'docs'))?.def.source).toEqual({
      kind: 'project',
      repoKey: REPO,
      organizationId: 'orgA',
    });
    const moved = { ...docs, def: { ...docs.def, args: ['-y', 'other-mcp'] } };
    const other = (
      await reportMcpRequests(store, { project: REPO, organizationId: 'orgB', requests: [moved] })
    ).requests[0]!;
    await expect(
      answerMcpRequest(store, other.id, { approve: true, organizationId: 'orgB' }),
    ).rejects.toMatchObject({ code: 'conflict' });
    const { markMcpServerEdited } = await import('@agentbox/core');
    await markMcpServerEdited(store, 'docs');
    const mine = (
      await reportMcpRequests(store, { project: REPO, organizationId: 'orgA', requests: [moved] })
    ).requests[0]!;
    await expect(
      answerMcpRequest(store, mine.id, { approve: true, organizationId: 'orgA' }),
    ).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(/admin changed/) });
  });

  it('a project the hub does not know is answered by an admin only', async () => {
    const store = memStore();
    const r = (await reportMcpRequests(store, { project: B, requests: [docs] })).requests[0]!;
    await expect(
      answerMcpRequest(store, r.id, { approve: true, mayAnswer: async () => false }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(await readMcpServer(store, 'docs')).toBeNull();
    await answerMcpRequest(store, r.id, { approve: true, mayAnswer: async () => true });
    expect(await readMcpServer(store, 'docs')).not.toBeNull();
  });

  it('a deleted server sets its approved requests back to pending', async () => {
    const store = memStore();
    const r = (await reportMcpRequests(store, { project: REPO, requests: [docs] })).requests[0]!;
    await answerMcpRequest(store, r.id, { approve: true });
    const { deleteMcpServer } = await import('@agentbox/core');
    await deleteMcpServer(store, 'docs');
    expect(await reopenMcpRequestsFor(store, 'docs')).toBe(1);
    expect((await listMcpRequests(store))[0]).toMatchObject({ name: 'docs', state: 'pending' });
  });
});

describe('projectKnownTo', () => {
  const tenant = { organizationId: 'orgA', teamId: null };
  it('knows a repo from a box of the organization or a registered repo project', async () => {
    const deps = {
      boxes: async () => [{ originUrl: 'git@github.com:Acme/App.git' }],
      repoProjects: async () => [{ originUrl: 'https://github.com/acme/web' }],
    };
    expect(await projectKnownTo(deps, REPO, tenant)).toBe(true);
    expect(await projectKnownTo(deps, 'github.com/acme/web', tenant)).toBe(true);
    expect(await projectKnownTo(deps, 'github.com/otherorg/repo', tenant)).toBe(false);
  });
});

describe('McpRequestApprovals', () => {
  function mailbox() {
    const prompts = new Map<
      string,
      {
        boxId: string;
        resolve: (r: { answer: 'y' | 'n'; cancelled?: boolean }) => void;
        org?: string;
      }
    >();
    return {
      prompts,
      handle: {
        prompts: {
          add: (boxId: string, ev: { id: string }, opts: { organizationId?: string } = {}) =>
            new Promise((resolve) => {
              prompts.set(ev.id, {
                boxId,
                resolve,
                ...(opts.organizationId ? { org: opts.organizationId } : {}),
              });
            }),
          resolve: (id: string, answer: 'y' | 'n', cancelled?: boolean) => {
            const p = prompts.get(id);
            if (!p) return false;
            prompts.delete(id);
            p.resolve({ answer, ...(cancelled ? { cancelled } : {}) });
            return true;
          },
        },
        subscribers: { broadcast: () => undefined },
      },
    };
  }

  it('parks a pending request, and a yes there approves it', async () => {
    const store = memStore();
    await reportMcpRequests(store, { project: REPO, organizationId: 'org1', requests: [docs] });
    const mb = mailbox();
    const approvals = new McpRequestApprovals({ store: () => store, log: () => undefined });
    approvals.attach(mb.handle as never);
    await approvals.sync();
    expect(mb.prompts.size).toBe(1);
    const [id, p] = [...mb.prompts.entries()][0]!;
    expect(p.org).toBe('org1');
    expect(p.boxId).toMatch(/^mcp-request:/);
    mb.handle.prompts.resolve(id, 'y');
    await new Promise((r) => setTimeout(r, 10));
    await approvals.sync();
    expect(await listMcpRequests(store, { state: 'approved' })).toHaveLength(1);
    expect(mb.prompts.size).toBe(0);
  });

  it('withdraws the prompt of a request answered by the route, without answering it again', async () => {
    const store = memStore();
    const r = (await reportMcpRequests(store, { project: REPO, requests: [docs] })).requests[0]!;
    const mb = mailbox();
    const approvals = new McpRequestApprovals({ store: () => store, log: () => undefined });
    approvals.attach(mb.handle as never);
    await approvals.sync();
    await answerMcpRequest(store, r.id, { approve: false });
    await approvals.sync();
    await new Promise((res) => setTimeout(res, 10));
    expect(mb.prompts.size).toBe(0);
    expect(await listMcpRequests(store, { state: 'declined' })).toHaveLength(1);
  });

  it('an answer through the approvals route returns the conflict and the missing keys', async () => {
    const store = memStore();
    await reportMcpRequests(store, { project: REPO, requests: [docs] });
    const mb = mailbox();
    const approvals = new McpRequestApprovals({ store: () => store, log: () => undefined });
    approvals.attach(mb.handle as never);
    await approvals.sync();
    const [id] = [...mb.prompts.keys()];
    const res = await approvals.answerFromApproval(id!, 'y', {});
    expect(res).toEqual({ handled: true, missingSecrets: ['DOCS_TOKEN'] });
    expect(mb.prompts.size).toBe(0);
    expect((await listMcpRequests(store, { state: 'approved' })).length).toBe(1);
    expect(await approvals.answerFromApproval('some-other-prompt', 'y', {})).toEqual({
      handled: false,
    });
    await putMcpServer(store, {
      name: 'clash',
      transport: 'stdio',
      command: 'node',
      placement: 'box',
      source: { kind: 'manual' },
    });
    await reportMcpRequests(store, {
      project: REPO,
      requests: [docs, { name: 'clash', origin: '.mcp.json', def: { command: 'npx' } }],
    });
    await approvals.sync();
    const clash = [...mb.prompts.keys()].find((k) => mb.prompts.get(k)!.boxId.length > 0)!;
    await expect(approvals.answerFromApproval(clash, 'y', {})).rejects.toMatchObject({
      code: 'conflict',
    });
  });
});
