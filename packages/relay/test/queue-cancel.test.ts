import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertTempHome } from '../../../scripts/test-home.js';
import { QUEUE_DIR, cancelQueueJob, readJob, writeJob, type QueueJob } from '../src/queue.js';

beforeAll(() => {
  assertTempHome();
});

const ids: string[] = [];
afterEach(async () => {
  for (const id of ids.splice(0)) await rm(join(QUEUE_DIR, `${id}.json`), { force: true });
});

function job(p: Partial<QueueJob> & { id: string }): QueueJob {
  ids.push(p.id);
  return {
    agent: 'claude-code',
    status: 'queued',
    boxName: 'b',
    providerName: 'vz',
    createdAt: new Date().toISOString(),
    logPath: '/dev/null',
    createOpts: { workspace: '/tmp' },
    ...p,
  } as QueueJob;
}

const id = (n: string): string => `qvitest-cancel-${String(process.pid)}-${n}`;

describe('cancelQueueJob', () => {
  it('drops a queued job without signalling anything', async () => {
    const kill = vi.fn();
    await writeJob(job({ id: id('q') }));
    const after = await cancelQueueJob(id('q'), { kill, pollMs: 50 });
    expect(after?.status).toBe('cancelled');
    expect(kill).not.toHaveBeenCalled();
  });

  it('stops a worker the loop started just as the queued job was cancelled', async () => {
    const j = job({ id: id('race'), status: 'queued' });
    await writeJob(j);
    const kill = vi.fn((_pid: number, sig: string) => {
      if (sig === 'SIGTERM') void writeJob({ ...j, status: 'cancelled', pid: 4250 });
    });
    const pending = cancelQueueJob(id('race'), { kill, alive: () => true, pollMs: 5 });
    // The loop's claim lands after the cancel's write.
    await new Promise((r) => setTimeout(r, 15));
    await writeJob({ ...j, status: 'running', pid: 4250 });
    const after = await pending;
    expect(kill).toHaveBeenCalledWith(4250, 'SIGTERM');
    expect(after?.status).toBe('cancelled');
  });

  it('returns a finished job unchanged', async () => {
    await writeJob(job({ id: id('d'), status: 'done', boxId: 'x' }));
    const after = await cancelQueueJob(id('d'), { kill: vi.fn() });
    expect(after?.status).toBe('done');
  });

  it('SIGTERMs a running worker and waits for it to mark itself cancelled', async () => {
    const j = job({ id: id('r'), status: 'running', pid: 4242, boxId: 'box1' });
    await writeJob(j);
    const kill = vi.fn((_pid: number, sig: string) => {
      // The worker tears down and records its own verdict.
      if (sig === 'SIGTERM') {
        setTimeout(() => void writeJob({ ...j, status: 'cancelled' }), 20);
      }
    });
    const after = await cancelQueueJob(id('r'), { kill, alive: () => true, pollMs: 5 });
    expect(kill).toHaveBeenCalledWith(4242, 'SIGTERM');
    expect(kill).not.toHaveBeenCalledWith(4242, 'SIGKILL');
    expect(after).toMatchObject({ status: 'cancelled', boxId: 'box1' });
  });

  it('kills a worker that outlives the grace period and marks the job', async () => {
    await writeJob(job({ id: id('k'), status: 'running', pid: 4243 }));
    const kill = vi.fn();
    const after = await cancelQueueJob(id('k'), {
      kill,
      alive: () => true,
      graceMs: 30,
      pollMs: 5,
    });
    expect(kill).toHaveBeenCalledWith(4243, 'SIGKILL');
    expect(after?.status).toBe('cancelled');
    expect((await readJob(id('k')))?.reason).toBe('cancelled by user');
  });

  it('marks a running job whose worker is already dead', async () => {
    await writeJob(job({ id: id('x'), status: 'running', pid: 4244 }));
    const kill = vi.fn();
    const after = await cancelQueueJob(id('x'), { kill, alive: () => false });
    expect(kill).not.toHaveBeenCalled();
    expect(after?.status).toBe('cancelled');
  });

  it('is null for an unknown id', async () => {
    expect(await cancelQueueJob(id('none'))).toBeNull();
  });
});
