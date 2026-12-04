// A pasted account's new token into the boxes already on it.
import { describe, expect, it } from 'vitest';
import type { BoxRecord } from '@agentbox/core';
import { applyTokenToBoxes, type TokenApplyDeps } from '../app/(subscriptions)/lib/token-apply';

const b = (id: string, provider: string, state = 'running') =>
  ({
    id,
    name: `n-${id}`,
    provider,
    accounts: { claude: 'mu4' },
    state,
  }) as unknown as BoxRecord & {
    state: string;
  };

function deps(boxes: (BoxRecord & { state: string })[], failOn?: string) {
  const calls: string[] = [];
  const d: TokenApplyDeps = {
    boxesOn: async () => boxes,
    boxState: async (box) => (box as BoxRecord & { state: string }).state,
    rewriteCloudEnv: async (box) => {
      if (box.id === failOn) throw new Error('ssh refused');
      calls.push(`env:${box.id}`);
    },
    prepareToken: async (box) => void calls.push(`prepare:${box.id}`),
    restartAgent: async (box) => void calls.push(`restart:${box.id}`),
  };
  return { d, calls };
}

describe('applyTokenToBoxes', () => {
  it('rewrites every running cloud box, restarts none, and says how to restart', async () => {
    const { d, calls } = deps([
      b('h1', 'hetzner'),
      b('d1', 'docker'),
      b('v1', 'vercel', 'paused'),
      b('e1', 'e2b', 'stopped'),
    ]);
    const r = await applyTokenToBoxes(d, { agent: 'claude', account: 'mu4' });
    // Approved without a restart too: a later CLI start never approves it.
    expect(calls).toEqual(['env:h1', 'prepare:h1', 'prepare:d1']);
    expect(r).toMatchObject({ pushed: 2, failed: 0 });
    const out = 'output' in r ? r.output : [];
    expect(out[0]).toMatch(/n-h1: claude uses the new token from its next start/);
    expect(out[0]).toMatch(/credentials renew claude\/mu4 --skip-sign-in --box n-h1/);
    expect(out[2]).toMatch(/n-v1: paused; its claude keeps the old token until it restarts/);
    expect(out[3]).toBe('n-e1: stopped; it gets the new token when it starts');
  });

  it('restarts the named boxes on it, and refuses one that is not on the account', async () => {
    const { d, calls } = deps([b('h1', 'hetzner'), b('h2', 'hetzner')]);
    const r = await applyTokenToBoxes(d, {
      agent: 'claude',
      account: 'mu4',
      boxIds: ['n-h2'],
      restart: true,
    });
    expect(calls).toEqual(['env:h2', 'prepare:h2', 'restart:h2']);
    expect(r).toMatchObject({ pushed: 1, failed: 0 });
    expect(
      await applyTokenToBoxes(d, { agent: 'claude', account: 'mu4', boxIds: ['other'] }),
    ).toEqual({ error: 'other is not on claude/mu4' });
  });

  it('one box failing does not stop the others', async () => {
    const { d, calls } = deps([b('h1', 'hetzner'), b('h2', 'hetzner')], 'h1');
    const r = await applyTokenToBoxes(d, { agent: 'claude', account: 'mu4' });
    expect(calls).toEqual(['env:h2', 'prepare:h2']);
    expect(r).toMatchObject({ pushed: 1, failed: 1 });
  });
});
