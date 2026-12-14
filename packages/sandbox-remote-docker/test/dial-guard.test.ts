import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoxRecord } from '@agentbox/core';

const { state, ensureTunnel } = vi.hoisted(() => ({
  state: { boxes: [] as BoxRecord[] },
  ensureTunnel: vi.fn(async () => ({ host: 'dialed' })),
}));
vi.mock('@agentbox/sandbox-core', async () => {
  const actual =
    await vi.importActual<typeof import('@agentbox/sandbox-core')>('@agentbox/sandbox-core');
  return { ...actual, readState: vi.fn(async () => state) };
});
vi.mock('../src/remote-docker.js', async () => {
  const actual =
    await vi.importActual<typeof import('../src/remote-docker.js')>('../src/remote-docker.js');
  return { ...actual, ensureTunnel };
});

import {
  ensureBoxTunnel,
  hubEngineDialDecision,
  HubEngineUnreachableError,
  sameControlBox,
} from '../src/dial-guard.js';
import { remoteDockerBackend } from '../src/backend.js';

const HUB_Y = 'https://hub-y.example.com';
const SANDBOX = 'hub/agentbox-b-for-a';

function hubBox(over: Partial<NonNullable<BoxRecord['cloud']>> = {}): BoxRecord {
  return {
    id: 'box-1',
    name: 'b-for-a',
    provider: 'remote-docker',
    cloud: { backend: 'remote-docker', sandboxId: SANDBOX, controlPlaneUrl: HUB_Y, ...over },
  } as unknown as BoxRecord;
}

describe('sameControlBox', () => {
  it('matches the deploy record by url host, domain or ip', () => {
    expect(sameControlBox(HUB_Y, { url: `${HUB_Y}/` })).toBe(true);
    expect(
      sameControlBox('https://203.0.113.7.sslip.io', { url: 'https://203.0.113.7.sslip.io' }),
    ).toBe(true);
    expect(sameControlBox(HUB_Y, { domain: 'hub-y.example.com' })).toBe(true);
    expect(sameControlBox('https://203.0.113.7', { ip: '203.0.113.7' })).toBe(true);
  });
  it('refuses another control box, no record, or a junk url', () => {
    expect(sameControlBox(HUB_Y, { url: 'https://hub-x.example.com' })).toBe(false);
    expect(sameControlBox(HUB_Y, null)).toBe(false);
    expect(sameControlBox('not a url', { url: HUB_Y })).toBe(false);
  });
});

describe('hubEngineDialDecision', () => {
  const deployed = { localHubAlias: { ssh: 'agentbox-hub' }, deploy: { url: HUB_Y } };

  it('dials any alias other than `hub`, and everything on the control box itself', () => {
    expect(hubEngineDialDecision({ alias: 'macmini', isControlBox: false, box: hubBox() })).toEqual(
      {
        kind: 'dial',
      },
    );
    expect(hubEngineDialDecision({ alias: 'hub', isControlBox: true, box: hubBox() })).toEqual({
      kind: 'dial',
    });
  });

  it('dials a box this computer built on its own engine (no control box, or host-seeded)', () => {
    const own = {
      ...hubBox(),
      cloud: { backend: 'remote-docker', sandboxId: SANDBOX },
    } as BoxRecord;
    expect(hubEngineDialDecision({ alias: 'hub', isControlBox: false, box: own }).kind).toBe(
      'dial',
    );
    expect(
      hubEngineDialDecision({
        alias: 'hub',
        isControlBox: false,
        box: hubBox({ hostSeeded: true }),
      }).kind,
    ).toBe('dial');
  });

  it('dials when this computer deployed the very control box that owns the box', () => {
    expect(
      hubEngineDialDecision({ alias: 'hub', isControlBox: false, box: hubBox(), ...deployed }),
    ).toEqual({
      kind: 'dial',
    });
  });

  // The sign-off bug: this computer's `hub` is ANOTHER live control box's engine.
  it('goes through the box’s own control box when the local `hub` is a different one', () => {
    const d = hubEngineDialDecision({
      alias: 'hub',
      isControlBox: false,
      box: hubBox(),
      localHubAlias: { ssh: 'agentbox-hub' },
      deploy: { url: 'https://hub-x.example.com' },
    });
    expect(d).toMatchObject({ kind: 'via-hub', controlPlaneUrl: HUB_Y });
  });

  it('fails closed: no alias, a foreign alias, or a `hub expose` record never dial', () => {
    for (const extra of [
      {},
      { localHubAlias: { ssh: 'someone@203.0.113.9' }, deploy: { url: HUB_Y } },
      { localHubAlias: { ssh: 'agentbox-hub' }, deploy: { url: HUB_Y, provider: 'local' } },
      { localHubAlias: { ssh: 'agentbox-hub' } },
    ]) {
      expect(
        hubEngineDialDecision({ alias: 'hub', isControlBox: false, box: hubBox(), ...extra }).kind,
      ).toBe('via-hub');
    }
  });
});

describe('the remote-docker backend under the guard', () => {
  let home: string;
  const prevHome = process.env.HOME;
  const prevWorker = process.env.AGENTBOX_HUB_WORKER;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dial-guard-'));
    process.env.HOME = home;
    delete process.env.AGENTBOX_HUB_WORKER;
    mkdirSync(join(home, '.agentbox', 'control-plane'), { recursive: true });
    // This computer deployed control box X and registered its engine as `hub`.
    writeFileSync(
      join(home, '.agentbox', 'remote-docker-hosts.json'),
      JSON.stringify({
        schema: 1,
        hosts: { hub: { ssh: 'agentbox-hub', createdAt: '', updatedAt: '' } },
      }),
    );
    writeFileSync(
      join(home, '.agentbox', 'control-plane', 'deploy.json'),
      JSON.stringify({ url: 'https://hub-x.example.com', ip: '203.0.113.8', sshKeyDir: '/k' }),
    );
    // ...and adopted a docker:hub box of control box Y.
    state.boxes = [hubBox()];
    ensureTunnel.mockClear();
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevWorker !== undefined) process.env.AGENTBOX_HUB_WORKER = prevWorker;
  });

  it('never opens a tunnel to the local `hub` engine for another control box’s box', async () => {
    await expect(ensureBoxTunnel(SANDBOX)).rejects.toBeInstanceOf(HubEngineUnreachableError);
    await expect(remoteDockerBackend.start({ sandboxId: SANDBOX })).rejects.toThrow(
      /control box https:\/\/hub-y\.example\.com/,
    );
    expect(ensureTunnel).not.toHaveBeenCalled();
  });

  it('sends exec and file transfers to the owning control box instead', async () => {
    const calls: { url: string; method: string; auth?: string; bytes: number }[] = [];
    const server = createServer((req, res) => {
      let bytes = 0;
      req.on('data', (c: Buffer) => (bytes += c.length));
      req.on('end', () => {
        calls.push({
          url: req.url ?? '',
          method: req.method ?? '',
          auth: req.headers.authorization,
          bytes,
        });
        if (req.url?.endsWith('/exec')) {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ exitCode: 0, stdout: 'hi\n', stderr: '' }));
        } else if (req.method === 'PUT') res.end(JSON.stringify({ path: '/tmp/x', size: bytes }));
        else res.end('from the box');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    state.boxes = [hubBox({ controlPlaneUrl: url })];
    process.env.AGENTBOX_HUB_API_KEY = 'k-test';
    try {
      const res = await remoteDockerBackend.exec({ sandboxId: SANDBOX }, 'echo hi');
      expect(res).toEqual({ exitCode: 0, stdout: 'hi\n', stderr: '' });
      const local = join(home, 'f.txt');
      writeFileSync(local, 'hi');
      await remoteDockerBackend.uploadFile({ sandboxId: SANDBOX }, local, '/tmp/x');
      const out = join(home, 'out');
      await remoteDockerBackend.downloadFile({ sandboxId: SANDBOX }, '/tmp/x', out);
      expect(readFileSync(out, 'utf8')).toBe('from the box');
    } finally {
      delete process.env.AGENTBOX_HUB_API_KEY;
      server.close();
    }
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST /api/v1/boxes/box-1/exec',
      'PUT /api/v1/boxes/box-1/file?path=%2Ftmp%2Fx',
      'GET /api/v1/boxes/box-1/file?path=%2Ftmp%2Fx',
    ]);
    expect(calls[1]?.bytes).toBe(2);
    expect(calls.every((c) => c.auth === 'Bearer k-test')).toBe(true);
    expect(ensureTunnel).not.toHaveBeenCalled();
  });

  it('dials as before once the local `hub` IS the owning control box', async () => {
    writeFileSync(
      join(home, '.agentbox', 'control-plane', 'deploy.json'),
      JSON.stringify({ url: HUB_Y, sshKeyDir: '/k' }),
    );
    await ensureBoxTunnel(SANDBOX);
    expect(ensureTunnel).toHaveBeenCalledTimes(1);
  });
});
