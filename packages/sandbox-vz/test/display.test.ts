import { mkdir, mkdtemp, rm } from 'node:fs/promises';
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
  it('is guarded so a second run changes nothing, and escapes the sed replacement', () => {
    const cmd = macosNovncAuthPatchCommand();
    expect(cmd).toMatch(/^test -f \/usr\/local\/share\/novnc\/core\/rfb\.js && \{ grep -qF /);
    expect(cmd).toContain("sudo -n sed -i ''");
    // `&` in a sed replacement is the match: each must be escaped.
    expect(cmd).toContain('types.includes(2) \\&\\& !(this._rfbCredentials \\&\\& ');
  });
});
