import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// BOXES_ROOT is resolved from $HOME at import, so HOME is redirected first and
// the module is imported after: these tests must never touch the real ~/.agentbox.
let home: string;
let mod: typeof import('../src/box-credentials.js');

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'agentbox-box-creds-'));
  vi.stubEnv('HOME', home);
  vi.resetModules();
  mod = await import('../src/box-credentials.js');
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const box = { id: 'b1', name: 'web', projectIndex: 2 };

describe('per-box credential file', () => {
  it('mounts the box`s own file over the agent`s in-box path', () => {
    expect(mod.boxCredentialMount(box, 'claude')).toBe(
      `${join(home, '.agentbox', 'boxes', 'b1-2-web', 'credentials', 'claude', '.credentials.json')}:/home/vscode/.claude/.credentials.json`,
    );
  });

  it('rewrites the same inode, so a running container sees the new login', async () => {
    const file = await mod.writeBoxCredentialFile(box, 'claude', '{"a":1}');
    const before = (await stat(file)).ino;
    await mod.writeBoxCredentialFile(box, 'claude', '{"b":2}');
    expect((await stat(file)).ino).toBe(before);
    expect(await readFile(file, 'utf8')).toBe('{"b":2}');
    // The box user (uid 1000) is not the host user on every Linux host.
    expect((await stat(file)).mode & 0o777).toBe(0o666);
    expect((await stat(join(file, '..'))).mode & 0o777).toBe(0o700);
  });

  it('writes a shorter blob without leaving the old tail', async () => {
    const file = await mod.writeBoxCredentialFile(box, 'claude', '{"long":"xxxxxxxxxxxxxxxx"}');
    await mod.writeBoxCredentialFile(box, 'claude', '{"s":1}');
    expect(await readFile(file, 'utf8')).toBe('{"s":1}');
  });

  it('removes the box`s credential files', async () => {
    const file = await mod.writeBoxCredentialFile(box, 'claude', '{}');
    await mod.removeBoxCredentialFiles(box);
    await expect(stat(file)).rejects.toThrow();
  });

  it('gives claude a logged-out placeholder, and no file to an agent without a safe empty value', () => {
    expect(mod.emptyCredentialPlaceholder('claude')).toBe('{}\n');
    expect(mod.emptyCredentialPlaceholder('codex')).toBeNull();
    expect(mod.emptyCredentialPlaceholder('opencode')).toBe('{}\n');
    expect(mod.emptyCredentialPlaceholder('pi')).toBe('{}\n');
  });
});

describe('volumeCredentialWriteScript (a write into an account volume)', () => {
  // The script runs in the box image's sh; it is POSIX, so this host's sh runs
  // it the same way, against a plain dir standing in for the volume.
  const runScript = async (file: string, content: string): Promise<void> => {
    const { execFileSync } = await import('node:child_process');
    execFileSync('sh', ['-c', mod.volumeCredentialWriteScript(), 'sh', file, ''], {
      input: content,
    });
  };

  it('keeps the inode a box`s credential bind sits on, longer or shorter', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentbox-vol-'));
    const file = join(dir, '.credentials.json');
    await runScript(file, '{"a":1}');
    const ino = (await stat(file)).ino;
    await runScript(file, `{"longer":"${'x'.repeat(40)}"}`);
    expect((await stat(file)).ino).toBe(ino);
    await runScript(file, '{"b":2}');
    expect((await stat(file)).ino).toBe(ino);
    // Cut back to the new length: no padding or old tail left.
    expect(await readFile(file, 'utf8')).toBe('{"b":2}');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(dir)).toEqual(['.credentials.json']);
    await rm(dir, { recursive: true, force: true });
  });

  it('creates a missing file and its parent, and replaces a symlink', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentbox-vol-'));
    const nested = join(dir, 'auth', 'auth.json');
    await runScript(nested, '{}');
    expect(await readFile(nested, 'utf8')).toBe('{}');
    const { lstat, symlink, writeFile } = await import('node:fs/promises');
    const target = join(dir, 'elsewhere.json');
    await writeFile(target, 'old');
    const link = join(dir, '.credentials.json');
    await symlink(target, link);
    await runScript(link, '{"c":3}');
    expect((await lstat(link)).isFile()).toBe(true);
    expect(await readFile(target, 'utf8')).toBe('old');
    await rm(dir, { recursive: true, force: true });
  });

  it('is what the seed and the sign-in write with, never a rename over the file', () => {
    const script = mod.volumeCredentialWriteScript();
    expect(script).toContain('conv=notrunc');
    // The only rename is onto a path that is missing or a symlink.
    expect(script.indexOf('mv -f')).toBeGreaterThan(script.indexOf('else'));
  });
});

describe('volumeCredentialSelfMount (a container that runs the agent on an account volume)', () => {
  it('mounts the volume`s credential file over itself', () => {
    expect(mod.volumeCredentialSelfMount('agentbox-claude-config-acct-work', 'claude')).toEqual([
      '--mount',
      'type=volume,src=agentbox-claude-config-acct-work,dst=/home/vscode/.claude/.credentials.json,volume-subpath=.credentials.json',
    ]);
  });

  it('is skipped on an engine older than API 1.45', async () => {
    const run = (v: string) => () => Promise.resolve({ exitCode: 0, stdout: `${v}\n`, stderr: '' });
    expect(await mod.engineSupportsVolumeSubpath(run('1.44'))).toBe(false);
    expect(await mod.engineSupportsVolumeSubpath(run('1.45'))).toBe(true);
    expect(await mod.engineSupportsVolumeSubpath(run('1.55'))).toBe(true);
    const old = run('1.41');
    expect(await mod.protectVolumeCredential('v', 'img', 'claude', old)).toEqual([]);
  });
});
