import { beforeEach, describe, expect, it, vi } from 'vitest';

/** A fake `.v2` client: records what the backend asks of Daytona. */
const fake = {
  create: vi.fn(),
  get: vi.fn(),
  images: { get: vi.fn(), list: vi.fn(), delete: vi.fn() },
};
vi.mock('@daytona/sdk', () => ({
  Daytona: class {
    get v2() {
      return fake;
    }
  },
}));
vi.mock('../src/prepared-state.js', async (orig) => ({
  ...(await orig<typeof import('../src/prepared-state.js')>()),
  readPreparedDaytonaState: () => ({
    schema: 3,
    base: { imageRef: 'img_base', contextSha256: 'x', cliVersion: '1', createdAt: 'x' },
    variants: { '': { imageRef: 'img_base' } },
  }),
}));
process.env.DAYTONA_API_KEY = 'test-key';
const { daytonaBackend, deleteImageOrQueue, DAYTONA_V2_CLASS, DAYTONA_LIFETIME_SECONDS } =
  await import('../src/backend.js');
const { pendingImageDeletes } = await import('../src/pending-deletes.js');

const notFound = Object.assign(new Error('not found'), { code: 'NOT_FOUND', statusCode: 404 });

beforeEach(() => {
  for (const f of [fake.create, fake.get, fake.images.get, fake.images.list, fake.images.delete]) {
    f.mockReset();
  }
});

describe('provision', () => {
  it('creates a persistent box as vscode in earth with a pausing lifecycle', async () => {
    fake.create.mockResolvedValue({ id: 'sbx_1', region: 'earth', state: 'started' });
    const h = await daytonaBackend.provision({
      name: 'b1',
      image: 'agentbox/box:dev',
      env: { AGENTBOX_BOX_ID: 'x' },
    });
    expect(fake.create).toHaveBeenCalledOnce();
    const [image, opts] = fake.create.mock.calls[0]!;
    expect(image).toBe('img_base');
    expect(opts).toMatchObject({
      region: 'earth',
      persistent: true,
      user: 'vscode',
      resources: { cpu: 2, memory: 4, disk: 20 },
      env: { DAYTONA_DOCKER_START: 'off', AGENTBOX_BOX_ID: 'x' },
      labels: { 'agentbox.name': 'b1' },
      lifecyclePolicy: {
        timeoutSeconds: DAYTONA_LIFETIME_SECONDS,
        onTimeout: 'pause',
        onIdleTimeout: 'pause',
        wakeOnRequest: true,
      },
    });
    expect(h).toMatchObject({ sandboxId: 'sbx_1', sandboxClass: DAYTONA_V2_CLASS });
  });

  it('applies --size at create', async () => {
    fake.create.mockResolvedValue({ id: 'sbx_2', state: 'started' });
    await daytonaBackend.provision({ name: 'b2', image: 'agentbox/box:dev', size: '4-8-40' });
    expect(fake.create.mock.calls[0]![1]).toMatchObject({
      resources: { cpu: 4, memory: 8, disk: 40 },
    });
  });

  // `create` returns the handle when its wait ends, an error state included.
  it('fails, and deletes the sandbox, when it never reached started', async () => {
    fake.create.mockResolvedValue({ id: 'sbx_bad', state: 'error', error: 'boot failed' });
    const del = vi.fn().mockResolvedValue(undefined);
    (fake as unknown as { delete: typeof del }).delete = del;
    await expect(
      daytonaBackend.provision({ name: 'b4', image: 'agentbox/box:dev' }),
    ).rejects.toThrow(/did not start \(state error: boot failed\)/);
    expect(del).toHaveBeenCalledWith('sbx_bad', { timeoutSeconds: 0 });
  });

  it('says a missing checkpoint image did not carry over from v0', async () => {
    fake.create.mockRejectedValue(notFound);
    await expect(
      daytonaBackend.provision({
        name: 'b3',
        image: 'agentbox/box:dev',
        snapshot: 'agentbox-ckpt-old',
      }),
    ).rejects.toThrow(/did not carry over to v2/);
  });
});

describe('checkpoints', () => {
  const h = { sandboxId: 'sbx_1', sandboxClass: DAYTONA_V2_CLASS };

  it('captures the running box and waits for the image', async () => {
    const captureImage = vi.fn().mockResolvedValue({ id: 'img_cap' });
    fake.get.mockResolvedValue({ captureImage });
    fake.images.get.mockResolvedValue({ id: 'img_cap', status: 'ready' });
    await daytonaBackend.createSnapshot!(h, 'agentbox-ckpt-x-1');
    expect(captureImage).toHaveBeenCalledWith({ name: 'agentbox-ckpt-x-1' });
    expect(fake.images.get).toHaveBeenCalledWith('img_cap', {
      wait: 'ready',
      timeoutSeconds: 1800,
    });
  });

  it('fails a capture that did not end ready', async () => {
    fake.get.mockResolvedValue({ captureImage: vi.fn().mockResolvedValue({ id: 'img_cap' }) });
    fake.images.get.mockResolvedValue({ id: 'img_cap', status: 'failed', error: 'boom' });
    await expect(daytonaBackend.createSnapshot!(h, 'n')).rejects.toThrow(/ended failed: boom/);
  });

  it('deletes by name through the list when get does not take a name', async () => {
    fake.images.get.mockRejectedValue(notFound);
    fake.images.list.mockResolvedValue({ items: [{ id: 'img_9', name: 'agentbox-ckpt-x-1' }] });
    await daytonaBackend.deleteSnapshot!('agentbox-ckpt-x-1');
    expect(fake.images.list).toHaveBeenCalledWith({ name: 'agentbox-ckpt-x-1', limit: 1 });
    expect(fake.images.delete).toHaveBeenCalledWith('img_9');
  });

  it('never deletes a search hit whose name is not the exact one', async () => {
    fake.images.get.mockRejectedValue(notFound);
    fake.images.list.mockResolvedValue({
      items: [{ id: 'img_other', name: 'agentbox-ckpt-x-10' }],
    });
    await daytonaBackend.deleteSnapshot!('agentbox-ckpt-x-1');
    expect(fake.images.delete).not.toHaveBeenCalled();
  });

  it('deletes a capture that did not end ready, and never captures twice', async () => {
    const captureImage = vi.fn().mockResolvedValue({ id: 'img_cap' });
    fake.get.mockResolvedValue({ captureImage });
    fake.images.get
      .mockResolvedValueOnce({ id: 'img_cap', status: 'failed' })
      .mockResolvedValueOnce({ id: 'img_cap' });
    await expect(daytonaBackend.createSnapshot!(h, 'n')).rejects.toThrow(/ended failed/);
    expect(captureImage).toHaveBeenCalledOnce();
    expect(fake.images.delete).toHaveBeenCalledWith('img_cap');
  });

  it('deletes the capture when the wait itself fails, without waiting again', async () => {
    const captureImage = vi.fn().mockResolvedValue({ id: 'img_cap' });
    fake.get.mockResolvedValue({ captureImage });
    fake.images.get
      .mockRejectedValueOnce(Object.assign(new Error('waited too long'), { statusCode: 504 }))
      .mockResolvedValueOnce({ id: 'img_cap' });
    await expect(daytonaBackend.createSnapshot!(h, 'n')).rejects.toThrow(/waited too long/);
    expect(fake.images.delete).toHaveBeenCalledWith('img_cap');
  });

  it('treats an image that is already gone as deleted', async () => {
    fake.images.get.mockRejectedValue(notFound);
    fake.images.list.mockResolvedValue({ items: [] });
    await expect(daytonaBackend.deleteSnapshot!('gone')).resolves.toBeUndefined();
    expect(fake.images.delete).not.toHaveBeenCalled();
  });
});

describe('exec', () => {
  it('gives the server 90% of the client budget, so a short one is not cut to nothing', async () => {
    const run = vi.fn().mockResolvedValue({ exitCode: 0, stdout: 'ok', stderr: '' });
    fake.get.mockResolvedValue({ process: { run } });
    const h = { sandboxId: 'sbx_1', sandboxClass: DAYTONA_V2_CLASS };
    const r = await daytonaBackend.exec(h, 'true', { attemptTimeoutMs: 10_000 });
    // executionTimeoutSeconds ends the process; timeoutSeconds alone only stops waiting.
    expect(run.mock.calls[0]![1]).toMatchObject({ executionTimeoutSeconds: 9, timeoutSeconds: 9 });
    expect(r).toEqual({ exitCode: 0, stdout: 'ok', stderr: '' });
  });
});

describe('deleteImageOrQueue', () => {
  // A replaced base still booted by a live box: Daytona answers 409.
  it('queues an image Daytona refuses to delete while a box uses it', async () => {
    const home = (await import('node:fs')).mkdtempSync(
      (await import('node:path')).join((await import('node:os')).tmpdir(), 'agentbox-q-'),
    );
    const realHome = process.env.HOME;
    process.env.HOME = home;
    try {
      fake.images.get.mockResolvedValue({ id: 'img_busy' });
      fake.images.delete.mockRejectedValue(Object.assign(new Error('in use'), { statusCode: 409 }));
      expect(await deleteImageOrQueue('img_busy')).toBe('queued');
      expect(pendingImageDeletes()).toEqual(['img_busy']);
    } finally {
      process.env.HOME = realHome;
    }
  });
});
