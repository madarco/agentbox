// Approvals and the activity ledger are read for the caller's organization: a
// second organization's rows are invisible, and answering cannot touch them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_ORGANIZATIONS, DEFAULT_TENANT_SCOPE, type TenantScope } from '@agentbox/core';
import {
  MemoryStore,
  PendingPrompts,
  SqliteActivityStore,
  type PromptResolution,
  type RelayServerHandle,
} from '@agentbox/relay';
import { answerApproval, listApprovals } from '../app/(approvals)/lib/approvals';
import type { HubBackend } from '../lib/boxes/backend-types';
import { dispatchApprovals } from './_approvals-dispatch';

// This machine's box records, which the state file would hold.
const records = vi.hoisted(() => ({ boxes: [] as unknown[] }));
vi.mock('@agentbox/sandbox-core', async (actual) => ({
  ...(await actual<typeof import('@agentbox/sandbox-core')>()),
  readState: async () => ({ version: 1, boxes: records.boxes }),
}));

const OTHER: TenantScope = { organizationId: 'org_other', teamId: null };

const get = async (path: string): Promise<unknown> => {
  const res = await dispatchApprovals(
    new Request(`http://hub.test/api/v1${path}`, { headers: { 'x-agentbox-actor': 'session' } }),
  );
  return res.json();
};

describe('approvals of another organization', () => {
  let handle: RelayServerHandle;
  let prompts: PendingPrompts;
  const settled = new Map<string, PromptResolution>();

  beforeEach(async () => {
    records.boxes = [];
    prompts = new PendingPrompts();
    const store = new MemoryStore();
    const reg = (boxId: string) => ({
      boxId,
      token: `tok-${boxId}`,
      name: boxId,
      registeredAt: new Date().toISOString(),
    });
    await store.registerBox(reg('mine'));
    await store.registerBox(reg('theirs'), OTHER);
    handle = {
      prompts,
      store,
      subscribers: { broadcast: () => {} },
    } as unknown as RelayServerHandle;
    settled.clear();
    for (const [id, boxId] of [
      ['p-mine', 'mine'],
      ['p-theirs', 'theirs'],
      ['p-unknown', 'gone'],
    ] as const) {
      void prompts.add(boxId, { id, kind: 'confirm', message: id }).then((r) => settled.set(id, r));
    }
    globalThis.__AGENTBOX_HUB_BACKEND = {
      listApprovals: (filter) => listApprovals(handle, filter),
      answerApproval: (...args) => answerApproval(handle, ...args),
    } as Partial<HubBackend> as HubBackend;
  });

  afterEach(() => {
    globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  });

  it("lists only the organization's boxes; a box the store does not know is the default's", async () => {
    const ids = async (filter: Parameters<typeof listApprovals>[1]) =>
      (await listApprovals(handle, filter)).map((a) => a.id).sort();
    expect(await ids(DEFAULT_TENANT_SCOPE)).toEqual(['p-mine', 'p-unknown']);
    expect(await ids(OTHER)).toEqual(['p-theirs']);
    expect(await ids(ALL_ORGANIZATIONS)).toEqual(['p-mine', 'p-theirs', 'p-unknown']);
    // The route reads with the caller's organization (the default one today).
    const listed = (await get('/approvals')) as { approvals: Array<{ id: string }> };
    expect(listed.approvals.map((a) => a.id).sort()).toEqual(['p-mine', 'p-unknown']);
  });

  it('reads a box the store forgot from its record', async () => {
    records.boxes = [{ id: 'gone', tenant: OTHER }];
    const ids = async (filter: Parameters<typeof listApprovals>[1]) =>
      (await listApprovals(handle, filter)).map((a) => a.id).sort();
    expect(await ids(DEFAULT_TENANT_SCOPE)).toEqual(['p-mine']);
    expect(await ids(OTHER)).toEqual(['p-theirs', 'p-unknown']);
  });

  it('hides every approval when the store cannot say whose box it is', async () => {
    const failing = {
      ...handle,
      store: { listBoxes: () => Promise.reject(new Error('store down')) },
    } as unknown as RelayServerHandle;
    expect(await listApprovals(failing, DEFAULT_TENANT_SCOPE)).toEqual([]);
    expect(await answerApproval(failing, 'p-mine', 'y')).toEqual({
      ok: false,
      error: 'no pending approval',
    });
    expect(prompts.all()).toHaveLength(3);
  });

  it("cannot answer another organization's approval, which stays pending", async () => {
    const res = await dispatchApprovals(
      new Request('http://hub.test/api/v1/approvals/p-theirs/answer', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agentbox-actor': 'session' },
        body: JSON.stringify({ answer: 'y' }),
      }),
    );
    expect(res.status).toBe(404);
    expect(await answerApproval(handle, 'p-mine', 'n', undefined, undefined, OTHER)).toEqual({
      ok: false,
      error: 'no pending approval',
    });
    expect(
      prompts
        .all()
        .map((p) => p.id)
        .sort(),
    ).toEqual(['p-mine', 'p-theirs', 'p-unknown']);

    expect(await answerApproval(handle, 'p-theirs', 'n', undefined, undefined, OTHER)).toEqual({
      ok: true,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(settled.get('p-theirs')).toEqual({ answer: 'n' });
    expect(settled.has('p-mine')).toBe(false);
  });
});

describe('activity of another organization', () => {
  afterEach(() => {
    globalThis.__AGENTBOX_HUB_ACTIVITY = undefined;
  });

  it('is not in GET /activity', async () => {
    const store = new SqliteActivityStore(':memory:');
    await store.append([
      { id: 'mine', type: 'box.paused', at: '2026-11-01T00:00:00.000Z', source: 'live' },
    ]);
    await store.append(
      [{ id: 'theirs', type: 'box.paused', at: '2026-11-02T00:00:00.000Z', source: 'live' }],
      OTHER,
    );
    globalThis.__AGENTBOX_HUB_ACTIVITY = store;
    const res = (await get('/activity')) as { events: Array<{ id: string }> };
    expect(res.events.map((e) => e.id)).toEqual(['mine']);
    expect((await store.list({}, OTHER)).map((e) => e.id)).toEqual(['theirs']);
  });
});
