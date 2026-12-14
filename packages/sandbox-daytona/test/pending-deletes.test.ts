import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  pendingImageDeletes,
  queueImageDelete,
  retryPendingImageDeletes,
} from '../src/pending-deletes.js';

let home: string;
const realHome = process.env.HOME;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agentbox-pending-deletes-'));
  process.env.HOME = home;
});
afterEach(() => {
  process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
});

describe('pending image deletes', () => {
  it('remembers a refused delete once', () => {
    queueImageDelete('img_old');
    queueImageDelete('img_old');
    expect(pendingImageDeletes()).toEqual(['img_old']);
  });

  it('drops what a retry deletes and keeps what Daytona still refuses', async () => {
    queueImageDelete('img_free');
    queueImageDelete('img_busy');
    const remove = vi.fn(async (ref: string) => {
      if (ref === 'img_busy') throw Object.assign(new Error('in use'), { statusCode: 409 });
    });
    const r = await retryPendingImageDeletes(remove);
    expect(r).toEqual({ deleted: ['img_free'], waiting: ['img_busy'] });
    expect(pendingImageDeletes()).toEqual(['img_busy']);
  });
});
