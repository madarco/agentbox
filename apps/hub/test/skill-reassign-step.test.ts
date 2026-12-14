// The skills step of a reassign, as the hub wires it (assign-backend.ts): it
// runs after the owner has changed, makes the box sync its skills, and fails
// the reassign when the box could not pull the new owner's set.
import { afterEach, describe, expect, it } from 'vitest';
import type { BoxRecord } from '@agentbox/core';
import type { BoxRegistration } from '@agentbox/relay';
import '../app/(boxes)/lib/assign-backend';
import { assignSteps, createAssignBackend, type AssignDeps } from '../app/(boxes)/lib/assign';
import type { SkillSyncOutcome } from '../app/(skills)/lib/skill-boxes';

const TENANT = { organizationId: 'org_default', teamId: null };

function world() {
  let reg: BoxRegistration = {
    boxId: 'b1',
    token: 't',
    name: 'b1',
    registeredAt: '2026-01-01T00:00:00.000Z',
    ownerUserId: 'u-a',
  };
  const deps: AssignDeps = {
    getRegistration: async () => reg,
    putRegistration: async (r) => void (reg = r),
    getRecord: async () => ({ id: 'b1', name: 'b1', ownerUserId: reg.ownerUserId }) as BoxRecord,
    setRecordOwner: async () => undefined,
    recordAssigned: async () => undefined,
    notify: () => undefined,
    detachClients: async () => 0,
    isMember: async (u) => ['u-a', 'u-b'].includes(u),
  };
  return { deps, owner: () => reg.ownerUserId };
}

/** A hub backend whose box sync answers `outcome`, noting the owner it saw. */
function hub(outcome: SkillSyncOutcome['status'], owner: () => string | undefined) {
  const seen: string[] = [];
  globalThis.__AGENTBOX_HUB_CUSTODY = {} as typeof globalThis.__AGENTBOX_HUB_CUSTODY;
  globalThis.__AGENTBOX_HUB_BACKEND = {
    syncSkillBoxes: async ({ boxIds }: { boxIds: string[] }) => {
      seen.push(`${boxIds.join(',')} as ${owner() ?? ''}`);
      return boxIds.map((boxId) => ({
        boxId,
        status: outcome,
        detail: outcome === 'failed' ? 'timed out' : '1 installed, 1 removed',
      }));
    },
  } as unknown as typeof globalThis.__AGENTBOX_HUB_BACKEND;
  return seen;
}

afterEach(() => {
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  globalThis.__AGENTBOX_HUB_CUSTODY = undefined;
});

describe('the skills step of a reassign', () => {
  it('is registered after the built-in steps, before the subscriptions', () => {
    expect(assignSteps().map((s) => s.name)).toEqual([
      'owner',
      'activity',
      'notify',
      'detach',
      // Multi-user phase 7's step, registered by assign-backend's import.
      'git-identity',
      // The owner's own box instructions, right after it.
      'box-instructions',
      'skills',
      'subscriptions',
      // Multi-user phase 10: a removal's pending login marks go once the box moved.
      'removal-marks',
    ]);
  });

  it("makes the box pull its new owner's set once the owner has changed", async () => {
    const w = world();
    const seen = hub('synced', w.owner);
    const backend = createAssignBackend(w.deps);
    await backend.assignBox('b1', {}, { userId: 'u-b', tenant: TENANT });
    await backend.settled('b1');
    const job = backend.assignStatus('b1')!;
    expect(job.status).toBe('done');
    expect(seen).toEqual(['b1 as u-b']);
    expect(job.steps.find((x) => x.name === 'skills')).toMatchObject({
      name: 'skills',
      ok: true,
      note: '1 installed, 1 removed',
    });
  });

  it('fails the reassign when the box could not sync', async () => {
    const w = world();
    hub('failed', w.owner);
    const backend = createAssignBackend(w.deps);
    await backend.assignBox('b1', {}, { userId: 'u-b', tenant: TENANT });
    await backend.settled('b1');
    const job = backend.assignStatus('b1')!;
    expect(job.status).toBe('failed');
    expect(job.error).toMatch(/^skills: .*timed out/);
  });

  it('passes on a stopped box (it pulls the set when it starts) and on a hub without a library', async () => {
    const w = world();
    hub('not-running', w.owner);
    const backend = createAssignBackend(w.deps);
    await backend.assignBox('b1', {}, { userId: 'u-b', tenant: TENANT });
    await backend.settled('b1');
    expect(backend.assignStatus('b1')!.status).toBe('done');

    globalThis.__AGENTBOX_HUB_CUSTODY = undefined;
    const w2 = world();
    const backend2 = createAssignBackend(w2.deps);
    await backend2.assignBox('b1', {}, { userId: 'u-b', tenant: TENANT });
    await backend2.settled('b1');
    expect(backend2.assignStatus('b1')!.steps.find((x) => x.name === 'skills')).toMatchObject({
      name: 'skills',
      ok: true,
      note: 'this hub has no skills library',
    });
  });
});
