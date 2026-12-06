import { describe, expect, it, vi } from 'vitest';

/**
 * `assign` on a box this machine's hub owns, beside a control box: owners exist
 * only on a hub with users, so it is refused in one line instead of failing on
 * the control box with `box not found`.
 */
let target = { mode: 'remote', url: 'https://cb.example.test', onThisMachine: false };
vi.mock('../src/commands/hub.js', () => ({ resolveHubTarget: async () => target }));

const { localBoxAssignRefusal } = await import('../src/commands/assign.js');

describe('localBoxAssignRefusal', () => {
  it('refuses a vz box and a local docker box beside a control box', async () => {
    for (const provider of ['vz', 'docker']) {
      expect(await localBoxAssignRefusal({ name: 'lhx', provider })).toMatch(
        /^lhx runs on this computer's hub, not on the control box at https:\/\/cb\.example\.test/,
      );
    }
  });

  it('lets a cloud box through', async () => {
    expect(await localBoxAssignRefusal({ name: 'c', provider: 'hetzner' })).toBeNull();
  });

  it('lets everything through when the hub is this machine', async () => {
    target = { mode: 'local', url: 'http://127.0.0.1:8787', onThisMachine: true };
    expect(await localBoxAssignRefusal({ name: 'lhx', provider: 'vz' })).toBeNull();
  });
});
