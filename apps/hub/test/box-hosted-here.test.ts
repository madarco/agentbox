import { describe, expect, it } from 'vitest';
import type { ListedBox } from '@agentbox/sandbox-docker';
import type { BoxRegistration, QueueJob } from '@agentbox/relay';
import { mapBox, mapJobToBox, mapRegistrationToBox } from '../app/(boxes)/lib/box-view';

/**
 * `hostedHere` lets a PC tell the boxes its own hub runs from the adopted
 * control-box copies the same hub also lists (local-hub-exception Phase 1).
 */
function listed(extra: Partial<ListedBox>): ListedBox {
  return {
    id: 'b1',
    name: 'b1',
    container: 'agentbox-b1',
    createdAt: '2026-12-01T10:00:00.000Z',
    state: 'running',
    agentStatus: {},
    shellSessions: [],
    workspacePath: '/nonexistent/proj',
    projectRoot: '/nonexistent/proj',
    ...extra,
  } as unknown as ListedBox;
}

const plane = 'https://cp.example';

describe('Box payload hostedHere', () => {
  it('is true for a docker box and every vz kind this hub built', () => {
    expect(mapBox(listed({})).hostedHere).toBe(true);
    for (const provider of ['vz', 'vz-macos', 'vz-omarchy']) {
      expect(mapBox(listed({ provider } as Partial<ListedBox>)).hostedHere, provider).toBe(true);
    }
  });

  it('is false for a docker-family copy adopted from the control box that built it', () => {
    const cloud = { controlPlaneUrl: plane } as ListedBox['cloud'];
    expect(mapBox(listed({ provider: 'remote-docker', cloud })).hostedHere).toBe(false);
  });

  it('is true for a box this machine seeded next to a control box', () => {
    const cloud = { controlPlaneUrl: plane, hostSeeded: true } as ListedBox['cloud'];
    expect(mapBox(listed({ provider: 'docker', cloud })).hostedHere).toBe(true);
  });

  it('is false for a cloud-provider box', () => {
    const cloud = { controlPlaneUrl: plane } as ListedBox['cloud'];
    expect(mapBox(listed({ provider: 'e2b', cloud })).hostedHere).toBe(false);
    expect(mapBox(listed({ provider: 'hetzner' })).hostedHere).toBe(false);
  });

  it('follows the provider on an in-flight create job', () => {
    const job = (providerName: string) =>
      ({
        id: 'j1',
        createdAt: '2026-12-01T10:00:00.000Z',
        createOpts: { workspace: '/nonexistent/proj' },
        agent: 'claude-code',
        providerName,
      }) as unknown as QueueJob;
    expect(mapJobToBox(job('vz'), 'creating').hostedHere).toBe(true);
    expect(mapJobToBox(job('docker'), 'creating').hostedHere).toBe(true);
    expect(mapJobToBox(job('e2b'), 'creating').hostedHere).toBe(false);
  });

  it('is false for a box known only through its registration', () => {
    const reg = {
      boxId: 'b2',
      token: 't',
      name: 'b2',
      registeredAt: '2026-12-01T10:00:00.000Z',
      backend: 'docker',
    } as BoxRegistration;
    expect(mapRegistrationToBox(reg).hostedHere).toBe(false);
  });
});
