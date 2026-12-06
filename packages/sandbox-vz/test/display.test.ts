import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureBoxWindow, hideBoxWindow, showBoxWindow } from '../src/display.js';
import { isProcessAlive, spawnHelper } from '../src/helper-client.js';
import { macosNovncAuthPatchCommand } from '../src/macos-novnc.js';
import { vzBoxDir } from '../src/paths.js';
import { writeFakeBinary } from './fake-helper.js';

const ID = 'vzo-abc123';
let home: string;
const spawned: number[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'vzd-'));
  await mkdir(vzBoxDir(ID, home), { recursive: true });
});

afterEach(async () => {
  for (const pid of spawned.splice(0)) {
    if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL');
  }
  await rm(home, { recursive: true, force: true });
});

async function start(mode: 'ok' | 'headless'): Promise<void> {
  const box = vzBoxDir(ID, home);
  const bin = await writeFakeBinary(box, mode);
  const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
  spawned.push(c.pid);
}

describe('the box window (fake binary, no VM)', () => {
  it('opens, focuses and closes the window', async () => {
    await start('ok');
    expect(await showBoxWindow(ID, { home, title: 'p4' })).toEqual({
      windowOpen: true,
      opened: true,
    });
    expect((await showBoxWindow(ID, { home })).opened).toBe(false);
    expect(await hideBoxWindow(ID, { home })).toEqual({ windowOpen: false });
  });

  it('captures a closed window by opening it for the shot and closing it again', async () => {
    await start('ok');
    const shot = await captureBoxWindow(ID, { home });
    expect(shot.transient).toBe(true);
    expect(shot.width).toBe(960);
    expect(shot.png.length).toBeGreaterThan(0);
    // Closed again: a second capture is transient too.
    expect((await captureBoxWindow(ID, { home })).transient).toBe(true);
    await showBoxWindow(ID, { home });
    expect((await captureBoxWindow(ID, { home })).transient).toBe(false);
  });

  it('says a headless box has no screen, in words', async () => {
    await start('headless');
    await expect(showBoxWindow(ID, { home })).rejects.toThrow(/no screen device/);
    await expect(captureBoxWindow(ID, { home })).rejects.toThrow(/no screen device/);
  });

  it('refuses a box that is not running and an id that is not one', async () => {
    await expect(showBoxWindow(ID, { home })).rejects.toThrow(/not running/);
    await expect(showBoxWindow('../etc', { home })).rejects.toThrow(/not a vz sandbox id/);
  });
});

describe('the macOS noVNC auth patch', () => {
  it('escapes the sed replacement', () => {
    const cmd = macosNovncAuthPatchCommand();
    expect(cmd).toContain("sudo -n sed -i '' ");
    expect(cmd).toContain('/usr/local/share/novnc/core/rfb.js');
    // `&` in a sed replacement is the match: each must be escaped.
    expect(cmd).toContain('types.includes(2) \\&\\& !(this._rfbCredentials \\&\\& ');
  });

  // The command uses BSD sed (`-i ''`), as the macOS guest has.
  const onMac = process.platform === 'darwin';
  const LOOP = '            for (let type of types) {';

  async function run(
    content: string | null,
  ): Promise<{ code: number; stderr: string; after: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'vzn-'));
    const file = join(dir, 'rfb.js');
    if (content !== null) await writeFile(file, content);
    // No sudo in a test: a stand-in that runs its arguments.
    await writeFile(join(dir, 'sudo'), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', {
      mode: 0o755,
    });
    const r = spawnSync('bash', ['-c', macosNovncAuthPatchCommand(file)], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` },
    });
    const after = content === null ? '' : await readFile(file, 'utf8');
    await rm(dir, { recursive: true, force: true });
    return { code: r.status ?? -1, stderr: r.stderr, after };
  }

  it.skipIf(!onMac)('patches the loop once, and a second run changes nothing', async () => {
    const first = await run(`a\n${LOOP}\nb\n`);
    expect(first.code).toBe(0);
    expect(first.after).toContain(
      'for (let type of (types.includes(2) && !(this._rfbCredentials && this._rfbCredentials.username) ? [2] : types)) {',
    );
    const second = await run(first.after);
    expect(second.code).toBe(0);
    expect(second.after).toBe(first.after);
  });

  it.skipIf(!onMac)(
    'fails, saying why, when the line has changed or noVNC is missing',
    async () => {
      const changed = await run('            for (const type of types) {\n');
      expect(changed.code).toBe(1);
      expect(changed.stderr).toMatch(/has changed; noVNC was left as it is/);
      expect(changed.after).toBe('            for (const type of types) {\n');
      const missing = await run(null);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toMatch(/no noVNC at /);
    },
  );
});
