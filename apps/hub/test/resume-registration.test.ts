// What a resume really registers for a box with no checkout on the resuming
// machine, and the project it is grouped under. Driven through the cloud provider
// so the payload is the one a PC (or the control box itself) sends.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectBaseName } from '@agentbox/config';
import type { BoxRecord, CloudBackend } from '@agentbox/core';
import {
  mergeRegistrationOrigin,
  registrationToBoxRecord,
  type BoxRegistration,
} from '@agentbox/relay';
import { createCloudProvider } from '@agentbox/sandbox-cloud';
import { hubBoxToRegistration } from '../../cli/src/control-plane/hub-adopt.js';
import { registrationNameSource, registrationProjectKey } from '../app/(projects)/lib/project-key';

const ORIGIN = 'https://github.com/o/r.git';
const PLANE = 'https://hub.example';

const backend: CloudBackend = {
  name: 'e2b',
  provision: async () => ({ sandboxId: 'sb' }),
  get: async () => null,
  start: async () => {},
  stop: async () => {},
  pause: async () => {},
  resume: async () => {},
  destroy: async () => {},
  state: async () => 'running' as const,
  exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  uploadFile: async () => {},
  downloadFile: async () => {},
  listFiles: async () => [],
  previewUrl: async (_h, port) => ({ url: `https://${String(port)}.example` }),
};

/** A box as a hub on another machine knows it. */
const hubReg: BoxRegistration = {
  boxId: 'b1',
  token: 't',
  name: 'fox',
  registeredAt: '2026-01-01T00:00:00.000Z',
  kind: 'cloud',
  backend: 'e2b',
  sandboxId: 'sb',
  originUrl: ORIGIN,
  originMachineId: 'pc-a',
  originFolder: '/home/a/r',
  worktrees: [{ containerPath: '/workspace', hostMainRepo: '/home/a/r', branch: 'agentbox/fox' }],
};

const opts = { controlPlaneUrl: PLANE, freshToken: () => 'tok' };
/** `agentbox hub adopt` on a PC with no checkout of the repo. */
const adopted = (): BoxRecord =>
  registrationToBoxRecord(
    hubBoxToRegistration(
      {
        id: 'b1',
        name: 'fox',
        task: 'fox',
        provider: 'e2b',
        status: 'running',
        branch: 'agentbox/fox',
        sandboxId: 'sb',
        originUrl: ORIGIN,
      },
      () => 'tok',
    ),
    opts,
  );
/** The control box driving a box it holds only as a registration. */
const hydrated = (): BoxRecord => registrationToBoxRecord(hubReg, opts);

let sent: BoxRegistration[];
const savedToken = process.env.AGENTBOX_RELAY_ADMIN_TOKEN;
beforeEach(() => {
  sent = [];
  process.env.AGENTBOX_RELAY_ADMIN_TOKEN = 'admin';
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === `${PLANE}/admin/register-box`) {
      sent.push(JSON.parse(String(init?.body)) as BoxRegistration);
    }
    return new Response('{}', { status: 200 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  if (savedToken === undefined) delete process.env.AGENTBOX_RELAY_ADMIN_TOKEN;
  else process.env.AGENTBOX_RELAY_ADMIN_TOKEN = savedToken;
});

async function resume(box: BoxRecord): Promise<BoxRegistration> {
  await createCloudProvider(backend).start(box);
  expect(sent).toHaveLength(1);
  return sent[0]!;
}

const repoProject = registrationProjectKey({ name: 'other', originUrl: ORIGIN }).id;

describe.each([
  ['a PC resuming a box it adopted with no checkout', adopted],
  ['the control box resuming its own hydrated box', hydrated],
])('%s', (_label, record) => {
  it('claims no origin folder or machine, and groups under the repo', async () => {
    const reg = await resume(record());
    expect(reg.originFolder).toBeUndefined();
    expect(reg.originMachineId).toBeUndefined();
    expect(reg.originUrl).toBe(ORIGIN);
    expect(registrationProjectKey(reg).id).toBe(repoProject);
    expect(projectBaseName(registrationNameSource(reg))).toBe('o/r');
  });

  it('groups under the repo when an older CLI had stamped /workspace', async () => {
    const reg = await resume(record());
    // The relay keeps the first stamp, so the next resume does not remove it.
    const stored = {
      ...reg,
      ...mergeRegistrationOrigin(reg, { originMachineId: 'pc-b', originFolder: '/workspace' }),
    };
    expect(stored.originFolder).toBe('/workspace');
    expect(registrationProjectKey(stored).id).toBe(repoProject);
    expect(projectBaseName(registrationNameSource(stored))).toBe('o/r');
  });
});

it('keeps the first machine that stamped a box the control box resumes', async () => {
  const reg = await resume(hydrated());
  expect(mergeRegistrationOrigin(reg, hubReg)).toMatchObject({
    originMachineId: 'pc-a',
    originFolder: '/home/a/r',
  });
});

it('still stamps the folder of a box whose checkout is on this machine', async () => {
  const reg = await resume(registrationToBoxRecord(hubReg, { ...opts, projectRoot: '/home/b/r' }));
  expect(reg.originFolder).toBe('/home/b/r');
  expect(reg.worktrees?.[0]?.hostMainRepo).toBe('/home/b/r');
});
