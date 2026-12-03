import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ calls: [] as string[], status: 'running' }));

vi.mock('../src/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/client.js')>()),
  makeHetznerClient: () => ({
    getServer: vi.fn(async () => ({ id: 42, status: mocks.status })),
    createImage: vi.fn(async () => {
      mocks.calls.push('image');
      return { image: { id: 7 } };
    }),
    getImage: vi.fn(async () => ({ id: 7, status: 'available' })),
  }),
}));

import { hetznerBackend } from '../src/backend.js';

const handle = { sandboxId: '42' };

function stubExec(exitCode: number, stderr = '') {
  return vi.spyOn(hetznerBackend, 'exec').mockImplementation(async (_h, cmd) => {
    mocks.calls.push(`exec:${cmd}`);
    return { exitCode, stdout: '', stderr };
  });
}

beforeEach(() => {
  mocks.calls.length = 0;
  mocks.status = 'running';
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('hetzner createSnapshot flush', () => {
  it('syncs the running box, with a bounded timeout, before imaging it', async () => {
    const exec = stubExec(0);
    await hetznerBackend.createSnapshot!(handle, 'ckpt');
    expect(mocks.calls).toEqual(['exec:sudo sync', 'image']);
    expect(exec.mock.calls[0]?.[2]?.attemptTimeoutMs).toBeGreaterThan(0);
  });

  it('refuses to image a running box it could not flush', async () => {
    stubExec(255, 'Connection timed out');
    await expect(hetznerBackend.createSnapshot!(handle, 'ckpt')).rejects.toThrow(
      /could not flush.*exit 255: Connection timed out/,
    );
    expect(mocks.calls).toEqual(['exec:sudo sync']);
  });

  it('refuses when the box is unreachable over ssh', async () => {
    vi.spyOn(hetznerBackend, 'exec').mockRejectedValue(new Error('no route'));
    await expect(hetznerBackend.createSnapshot!(handle, 'ckpt')).rejects.toThrow('no route');
    expect(mocks.calls).toEqual([]);
  });

  it('images a powered-off box without trying to reach it', async () => {
    mocks.status = 'off';
    const exec = stubExec(255);
    await hetznerBackend.createSnapshot!(handle, 'ckpt');
    expect(exec).not.toHaveBeenCalled();
    expect(mocks.calls).toEqual(['image']);
  });
});
