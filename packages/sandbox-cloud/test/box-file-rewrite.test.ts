import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CloudBackend, CloudHandle } from '@agentbox/core';
import { rewriteBoxFile } from '../src/sync/box-file-rewrite.js';

/** A backend whose "box" is this machine: exec runs sh, uploadFile copies. */
function localBackend(): CloudBackend {
  return {
    exec: async (_h: CloudHandle, cmd: string) => {
      try {
        const stdout = execFileSync('sh', ['-c', cmd], { encoding: 'utf8' });
        return { exitCode: 0, stdout, stderr: '' };
      } catch (err) {
        const e = err as { status?: number; stdout?: string; stderr?: string };
        return { exitCode: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
      }
    },
    uploadFile: async (_h: CloudHandle, local: string, remote: string) =>
      copyFileSync(local, remote),
  } as unknown as CloudBackend;
}

const handle = {} as CloudHandle;

describe('rewriteBoxFile', () => {
  it('reads, rewrites and replaces a box file byte for byte', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'box-rewrite-'));
    const f = join(dir, 'config.toml');
    writeFileSync(f, 'a = "ü é"\n[x]\n');
    const r = await rewriteBoxFile(localBackend(), handle, f, (t) => t.replace('[x]', '[y]'));
    expect(r).toBe('rewritten');
    expect(readFileSync(f, 'utf8')).toBe('a = "ü é"\n[y]\n');
    expect(await rewriteBoxFile(localBackend(), handle, f, () => null)).toBe('unchanged');
    expect(await rewriteBoxFile(localBackend(), handle, join(dir, 'nope'), () => 'x')).toBe(
      'missing',
    );
  });

  it('leaves the file intact when the upload never arrived', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'box-rewrite-fail-'));
    const f = join(dir, 'config.toml');
    writeFileSync(f, 'keep = true\n');
    const backend = localBackend() as unknown as { uploadFile: () => Promise<void> };
    backend.uploadFile = async () => undefined; // nothing lands at the remote path
    const r = await rewriteBoxFile(
      backend as unknown as CloudBackend,
      handle,
      f,
      () => 'new = 1\n',
    );
    expect(r).toBe('failed');
    expect(readFileSync(f, 'utf8')).toBe('keep = true\n');
  });
});
