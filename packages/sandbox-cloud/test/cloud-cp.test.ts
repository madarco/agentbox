import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { execa } from 'execa';
import type { CloudBackend, CloudHandle } from '@agentbox/core';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  downloadFromCloudBox,
  pullAgentConfigFromCloudBox,
  pullCloudDirContents,
  pullCloudFilesByName,
  uploadToCloudBox,
} from '../src/cloud-cp.js';
import { makeMockCloudBackend } from '../src/mock-backend.js';

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'cloud-cp-'));
});

/** The bash one-liner handed to backend.exec lives at args[1] of the exec call. */
async function uploadAndGetCmd(boxDst: string): Promise<string> {
  const src = join(workspace, 'rollout.jsonl');
  await writeFile(src, '{}');
  const backend = makeMockCloudBackend();
  const handle = await backend.provision({ name: 'b', image: 'i' });
  // The mock's exec prints nothing, so the upload rightly reports "did not
  // land"; this helper only inspects the generated script.
  await uploadToCloudBox(backend, handle, [src], boxDst).catch(() => undefined);
  const execCall = backend.calls.find((c) => c.method === 'exec');
  return String(execCall!.args[1]);
}

describe('uploadToCloudBox parent-chain chown', () => {
  it('chowns the landed path, and walks parents only strictly under $HOME', async () => {
    const cmd = await uploadAndGetCmd('/home/vscode/.codex/sessions/2026/06/26/');
    expect(cmd).toContain('chown -R "$(id -un):$(id -gn)" "$final"');
    // The walk is guarded by a case on the FINAL path: strictly under home
    // only (never `/home/vscode` itself, whose dirname would be `/home`).
    expect(cmd).toContain('case "$final" in /home/vscode/*)');
    expect(cmd).toContain('while [ "$p" != /home/vscode ]');
  });
});

/**
 * A stand-in box on THIS machine: uploadFile/downloadFile copy, exec runs the
 * generated script for real. What the script does to files is the point.
 */
function localBackend() {
  return {
    name: 'local',
    uploadFile: async (_h: unknown, local: string, remote: string) => {
      await copyFile(local, remote);
    },
    downloadFile: async (_h: unknown, remote: string, local: string) => {
      await copyFile(remote, local);
    },
    exec: async (_h: unknown, cmd: string) => {
      const r = await execa('bash', ['-c', cmd], { reject: false });
      return { exitCode: r.exitCode ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
  } as unknown as CloudBackend;
}

describe('uploadToCloudBox fails loudly when the copy did not land', () => {
  it('rejects an exec that exits 0 without the landed marker', async () => {
    // The Daytona benchmark bug: `cp` said OK while nothing was written. An
    // exec that never ran the box-side script must not read as success.
    const src = join(workspace, 'f.txt');
    await writeFile(src, 'x');
    const backend = makeMockCloudBackend();
    const handle = await backend.provision({ name: 'b', image: 'i' });
    await expect(uploadToCloudBox(backend, handle, [src], '/tmp/x')).rejects.toThrow(
      /did not land/,
    );
  });
});

describe('cloud cp never touches a file beside the destination (Hetzner sign-off of #426)', () => {
  it('`cp fromHost ./README.md .` from a subfolder lands in the subfolder and keeps the box README', async () => {
    const box = join(workspace, 'box');
    await mkdir(join(box, 's7'), { recursive: true });
    await writeFile(join(box, 'README.md'), "the box's own README");
    await writeFile(join(box, '.env'), 'SECRET=box');
    const pc = join(workspace, 'pc');
    await mkdir(pc);
    await writeFile(join(pc, 'README.md'), "the PC's README");
    // The destination exactly as the old ctl sent it: `.` resolved, no slash.
    const r = await uploadToCloudBox(
      localBackend(),
      {} as CloudHandle,
      [join(pc, 'README.md')],
      join(box, 's7'),
    );
    expect(r.finalPath).toBe(join(box, 's7', 'README.md'));
    expect(await readFile(join(box, 's7', 'README.md'), 'utf8')).toBe("the PC's README");
    expect(await readFile(join(box, 'README.md'), 'utf8')).toBe("the box's own README");
    expect(await readFile(join(box, '.env'), 'utf8')).toBe('SECRET=box');
  });

  it('a rename upload does not clobber a file of the source name next to the target', async () => {
    const box = join(workspace, 'box2');
    await mkdir(box, { recursive: true });
    await writeFile(join(box, 'data.csv'), 'keep me');
    const src = join(workspace, 'data.csv');
    await writeFile(src, 'incoming');
    await uploadToCloudBox(localBackend(), {} as CloudHandle, [src], join(box, 'renamed.csv'));
    expect(await readFile(join(box, 'renamed.csv'), 'utf8')).toBe('incoming');
    expect(await readFile(join(box, 'data.csv'), 'utf8')).toBe('keep me');
  });

  it('a rename download does not clobber a host file of the source name', async () => {
    const box = join(workspace, 'box3');
    await mkdir(box, { recursive: true });
    await writeFile(join(box, 'out.txt'), 'from the box');
    const host = join(workspace, 'host3');
    await mkdir(host);
    await writeFile(join(host, 'out.txt'), 'host file to keep');
    await downloadFromCloudBox(
      localBackend(),
      {} as CloudHandle,
      [join(box, 'out.txt')],
      join(host, 'copy.txt'),
    );
    expect(await readFile(join(host, 'copy.txt'), 'utf8')).toBe('from the box');
    expect(await readFile(join(host, 'out.txt'), 'utf8')).toBe('host file to keep');
  });
});

describe('cloud cp multi-source', () => {
  it('uploads each source under the dest dir (one extract per source)', async () => {
    const a = join(workspace, 'a.txt');
    const b = join(workspace, 'b.txt');
    await writeFile(a, 'a');
    await writeFile(b, 'b');
    const backend = makeMockCloudBackend();
    const mockExec = backend.exec.bind(backend);
    backend.exec = async (...args) => {
      await mockExec(...args);
      return { exitCode: 0, stdout: '__AGENTBOX_CP_FINAL__=/workspace/dest/x', stderr: '' };
    };
    const handle = await backend.provision({ name: 'b', image: 'i' });
    const r = await uploadToCloudBox(backend, handle, [a, b], '/workspace/dest/');
    expect(r.finalPath).toBe('/workspace/dest/');
    // One staged upload + one extract exec per source (serial loop).
    expect(backend.calls.filter((c) => c.method === 'uploadFile')).toHaveLength(2);
    expect(backend.calls.filter((c) => c.method === 'exec')).toHaveLength(2);
  });

  it('rejects multiple upload sources when the dest is not a directory', async () => {
    const a = join(workspace, 'a.txt');
    const b = join(workspace, 'b.txt');
    await writeFile(a, 'a');
    await writeFile(b, 'b');
    const backend = makeMockCloudBackend();
    const handle = await backend.provision({ name: 'b', image: 'i' });
    await expect(uploadToCloudBox(backend, handle, [a, b], '/workspace/dest')).rejects.toThrow(
      /destination is not a directory/,
    );
  });

  it('rejects multiple download sources when the host dest is not a directory', async () => {
    const backend = makeMockCloudBackend();
    const handle = await backend.provision({ name: 'b', image: 'i' });
    const dst = join(workspace, 'not-a-dir.txt');
    await writeFile(dst, 'x');
    await expect(
      downloadFromCloudBox(backend, handle, ['/workspace/a', '/workspace/b'], dst),
    ).rejects.toThrow(/destination is not a directory/);
  });
});

describe('the workspace download never unpacks a .git (#432, owner decision)', () => {
  it("leaves the destination's .git untouched, and still lands the files", async () => {
    const box = join(workspace, 'box-ws');
    await mkdir(join(box, '.git'), { recursive: true });
    await mkdir(join(box, 'nested', '.git'), { recursive: true });
    await writeFile(join(box, '.git', 'HEAD'), 'ref: refs/heads/agentbox/box\n');
    await writeFile(join(box, '.git', 'config'), '[core]\n\tshallow = true\n');
    await writeFile(join(box, 'nested', '.git', 'HEAD'), 'box nested\n');
    await writeFile(join(box, 'app.ts'), 'from the box');
    const host = join(workspace, 'host-project');
    await mkdir(join(host, '.git'), { recursive: true });
    await writeFile(join(host, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(host, '.git', 'config'), '[remote "origin"]\n');
    await writeFile(join(host, 'app.ts'), 'old');

    await pullCloudDirContents(localBackend(), {} as CloudHandle, box, host);

    expect(await readFile(join(host, 'app.ts'), 'utf8')).toBe('from the box');
    expect(await readFile(join(host, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
    expect(await readFile(join(host, '.git', 'config'), 'utf8')).toBe('[remote "origin"]\n');
    await expect(readFile(join(host, 'nested', '.git', 'HEAD'), 'utf8')).rejects.toThrow();
  });
});

describe('pullCloudFilesByName (download env / config on a cloud box)', () => {
  it('lands only the named files at their relative paths, skipping pruned dirs and .git', async () => {
    const box = join(workspace, 'box');
    await mkdir(join(box, 'api'), { recursive: true });
    await mkdir(join(box, 'node_modules', 'x'), { recursive: true });
    await mkdir(join(box, '.git'), { recursive: true });
    await writeFile(join(box, '.env'), 'A=box');
    await writeFile(join(box, 'api', '.env.local'), 'B=box');
    await writeFile(join(box, 'agentbox.yaml'), 'tasks: {}');
    await writeFile(join(box, 'README.md'), 'not an env file');
    await writeFile(join(box, 'node_modules', 'x', '.env'), 'pruned');
    await writeFile(join(box, '.git', '.env'), 'pruned');
    const pc = join(workspace, 'pc');
    await mkdir(pc, { recursive: true });
    await writeFile(join(pc, '.env'), 'A=pc');
    await writeFile(join(pc, 'README.md'), 'the pc readme');

    const r = await pullCloudFilesByName(localBackend(), {} as CloudHandle, box, pc, [
      '.env',
      '.env.*',
      'agentbox.yaml',
    ]);
    expect([...r.files].sort()).toEqual(['.env', 'agentbox.yaml', 'api/.env.local']);
    expect(await readFile(join(pc, '.env'), 'utf8')).toBe('A=box');
    expect(await readFile(join(pc, 'api', '.env.local'), 'utf8')).toBe('B=box');
    expect(await readFile(join(pc, 'README.md'), 'utf8')).toBe('the pc readme');
    await expect(readFile(join(pc, 'node_modules', 'x', '.env'), 'utf8')).rejects.toThrow();
    await expect(readFile(join(pc, '.git', '.env'), 'utf8')).rejects.toThrow();
  });

  it('reports nothing and writes nothing when no file matches', async () => {
    const box = join(workspace, 'box2');
    await mkdir(box, { recursive: true });
    await writeFile(join(box, 'README.md'), 'x');
    const pc = join(workspace, 'pc2');
    const r = await pullCloudFilesByName(localBackend(), {} as CloudHandle, box, pc, [
      'agentbox.yaml',
    ]);
    expect(r.files).toEqual([]);
    await expect(readFile(join(pc, 'README.md'), 'utf8')).rejects.toThrow();
  });
});

describe('pullAgentConfigFromCloudBox', () => {
  it('refuses rather than fall back to a partial pull when the agent module is not loaded', async () => {
    // No agent registered in this test's module graph, as in a bare relay bin.
    await expect(
      pullAgentConfigFromCloudBox(localBackend(), {} as CloudHandle, 'claude'),
    ).rejects.toThrow(/no claude download module loaded/);
  });
});
