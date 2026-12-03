import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ calls: [] as string[], status: 'active' }));

vi.mock('../src/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/client.js')>()),
  makeDigitalOceanClient: () => ({
    getDroplet: vi.fn(async () => ({ id: 42, status: mocks.status })),
    snapshotDroplet: vi.fn(async () => {
      mocks.calls.push('image');
      return { id: 7, status: 'completed' };
    }),
    getAction: vi.fn(async () => ({ id: 7, status: 'completed' })),
  }),
}));

import { digitaloceanBackend } from '../src/backend.js';

const handle = { sandboxId: '42' };

function stubExec(exitCode: number, stderr = '') {
  return vi.spyOn(digitaloceanBackend, 'exec').mockImplementation(async (_h, cmd) => {
    mocks.calls.push(`exec:${cmd}`);
    return { exitCode, stdout: '', stderr };
  });
}

beforeEach(() => {
  mocks.calls.length = 0;
  mocks.status = 'active';
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('digitalocean createSnapshot flush', () => {
  it('syncs the running box, with a bounded timeout, before imaging it', async () => {
    const exec = stubExec(0);
    await digitaloceanBackend.createSnapshot!(handle, 'ckpt');
    expect(mocks.calls).toEqual(['exec:sudo sync', 'image']);
    expect(exec.mock.calls[0]?.[2]?.attemptTimeoutMs).toBeGreaterThan(0);
  });

  it('refuses to image a running box it could not flush', async () => {
    stubExec(255, 'Connection timed out');
    await expect(digitaloceanBackend.createSnapshot!(handle, 'ckpt')).rejects.toThrow(
      /could not flush.*exit 255: Connection timed out/,
    );
    expect(mocks.calls).toEqual(['exec:sudo sync']);
  });

  it('refuses when the box is unreachable over ssh', async () => {
    vi.spyOn(digitaloceanBackend, 'exec').mockRejectedValue(new Error('no route'));
    await expect(digitaloceanBackend.createSnapshot!(handle, 'ckpt')).rejects.toThrow('no route');
    expect(mocks.calls).toEqual([]);
  });

  it('images a powered-off box without trying to reach it', async () => {
    mocks.status = 'off';
    const exec = stubExec(255);
    await digitaloceanBackend.createSnapshot!(handle, 'ckpt');
    expect(exec).not.toHaveBeenCalled();
    expect(mocks.calls).toEqual(['image']);
  });
});
