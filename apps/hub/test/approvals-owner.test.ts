// Approvals name their box's owner and come to the owner first; any member
// answers one, and the answer records who.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configureActivityLedger,
  MemoryStore,
  PendingPrompts,
  SqliteActivityStore,
  type RelayServerHandle,
} from '@agentbox/relay';
import { answerApproval } from '../app/(approvals)/lib/approvals';
import type { HubBackend } from '../lib/boxes/backend-types';
import { dispatchApprovals } from './_approvals-dispatch';

vi.mock('server-only', () => ({}));
vi.mock('../app/(iam)/lib/people', () => ({
  hasUsers: () => true,
  isMember: async () => true,
  userNames: async (ids: Iterable<string>) => {
    const known: Record<string, string> = { 'u-a': 'Ada', 'u-b': 'Bo' };
    return new Map([...ids].filter((id) => known[id]).map((id) => [id, known[id]!]));
  },
}));

const approval = (id: string, boxId: string) => ({
  id,
  boxId,
  kind: 'confirm',
  message: id,
  defaultAnswer: 'n',
  createdAt: 1,
});

afterEach(() => {
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
});

describe('GET /approvals', () => {
  beforeEach(() => {
    globalThis.__AGENTBOX_HUB_BACKEND = {
      listApprovals: async () => [
        approval('p-ada', 'box-ada'),
        approval('p-bo', 'box-bo'),
        approval('p-none', 'box-none'),
      ],
      getData: async () => ({
        user: { login: 'u', name: 'u' },
        projects: [],
        workspaces: [],
        boxes: [
          { id: 'box-ada', ownerUserId: 'u-a' },
          { id: 'box-bo', ownerUserId: 'u-b' },
          { id: 'box-none' },
        ],
        approvals: [],
        providers: [],
        controlPlane: null,
      }),
    } as unknown as HubBackend;
  });

  const list = async (user: string | null) =>
    (
      (await (
        await dispatchApprovals(
          new Request('http://hub.test/api/v1/approvals', {
            headers: {
              'x-agentbox-actor': user ? 'session' : 'hub-token',
              'x-agentbox-organization': 'org_default',
              'x-agentbox-role': 'member',
              ...(user ? { 'x-agentbox-user': user } : {}),
            },
          }),
        )
      ).json()) as { approvals: { id: string; owner?: { name: string }; mine?: boolean }[] }
    ).approvals;

  it("puts the caller's own first and names every owner", async () => {
    const rows = await list('u-b');
    expect(rows.map((r) => [r.id, r.owner?.name, r.mine])).toEqual([
      ['p-bo', 'Bo', true],
      ['p-ada', 'Ada', false],
      ['p-none', undefined, undefined],
    ]);
  });

  it('keeps the order for a caller with no person', async () => {
    const rows = await list(null);
    expect(rows.map((r) => r.id)).toEqual(['p-ada', 'p-bo', 'p-none']);
    expect(rows.every((r) => r.mine === undefined)).toBe(true);
  });
});

describe('answering', () => {
  it('records who answered, on the ledger and in the broadcast', async () => {
    const ledger = new SqliteActivityStore(':memory:');
    await ledger.migrate();
    configureActivityLedger(ledger);
    const prompts = new PendingPrompts();
    const broadcasts: unknown[] = [];
    const handle = {
      prompts,
      store: new MemoryStore(),
      subscribers: { broadcast: (...args: unknown[]) => broadcasts.push(args) },
    } as unknown as RelayServerHandle;
    void prompts.add('b1', { id: 'p1', kind: 'confirm', message: 'go?' });
    expect(await answerApproval(handle, 'p1', 'y', undefined, undefined, undefined, 'u-b')).toEqual(
      {
        ok: true,
      },
    );
    expect(broadcasts).toEqual([['b1', 'prompt-resolved', { id: 'p1', answeredBy: 'u-b' }]]);
    // The ledger write is fire-and-forget: wait for the row rather than a fixed delay.
    let rows = await ledger.list({ types: ['approval.answered'] }, 'all-organizations');
    for (let i = 0; i < 200 && rows.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
      rows = await ledger.list({ types: ['approval.answered'] }, 'all-organizations');
    }
    expect(rows.map((r) => [r.boxId, r.actorUserId])).toEqual([['b1', 'u-b']]);
    configureActivityLedger(null);
  });
});
