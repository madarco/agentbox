import { existsSync } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { Server } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HelperClient,
  HelperError,
  connectHelper,
  helperPaths,
  helperRequest,
  isHelperPidFor,
  isProcessAlive,
  probeHelper,
  spawnHelper,
  writeVmConfig,
  type ShowResult,
} from '../src/index.js';
import { fakeSocket, tempBoxDir, writeFakeBinary } from './fake-helper.js';

let box: string;
let server: Server | null = null;
const spawned: number[] = [];

beforeEach(async () => {
  box = await tempBoxDir();
});

afterEach(async () => {
  if (server) await new Promise((r) => server!.close(r));
  server = null;
  for (const pid of spawned.splice(0)) {
    if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL');
  }
  await rm(box, { recursive: true, force: true });
});

const ok = (result: unknown) => () => ({ ok: true, result });

describe('helperRequest', () => {
  it('sends op and args with an id and resolves the result', async () => {
    let seen: Record<string, unknown> | undefined;
    server = await fakeSocket(helperPaths(box).socket, {
      ip: (req) => {
        seen = req;
        return { ok: true, result: { ip: '192.168.64.9', source: 'lease-name' } };
      },
    });
    const r = await helperRequest(helperPaths(box).socket, 'ip', { waitMs: 5 });
    expect(r).toEqual({ ip: '192.168.64.9', source: 'lease-name' });
    expect(seen).toMatchObject({ op: 'ip', waitMs: 5 });
    expect(typeof seen?.id).toBe('number');
  });

  it('maps a helper error to HelperError with its code', async () => {
    server = await fakeSocket(helperPaths(box).socket, {
      save: () => ({ ok: false, error: { code: 'save_unsupported', message: 'virtiofs share' } }),
    });
    const err = await helperRequest(helperPaths(box).socket, 'save').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HelperError);
    expect((err as HelperError).code).toBe('save_unsupported');
    expect((err as HelperError).op).toBe('save');
  });

  it('ignores replies for other ids', async () => {
    server = await fakeSocket(helperPaths(box).socket, {
      state: (req) => {
        return new Promise((res) => {
          // A stray line for another id first, then ours.
          res({ ok: true, result: { pid: 1 }, id: (req.id as number) + 1000 });
        });
      },
    });
    const err = await helperRequest(helperPaths(box).socket, 'state', {}, { timeoutMs: 200 }).catch(
      (e: unknown) => e,
    );
    expect((err as HelperError).code).toBe('timeout');
  });

  it('reports not_running when nothing listens', async () => {
    const err = await helperRequest(helperPaths(box).socket, 'state').catch((e: unknown) => e);
    expect((err as HelperError).code).toBe('not_running');
  });

  it('reports disconnected when the helper closes without answering', async () => {
    server = await fakeSocket(helperPaths(box).socket, {}, { closeOn: ['stop'] });
    const err = await helperRequest(helperPaths(box).socket, 'stop').catch((e: unknown) => e);
    expect((err as HelperError).code).toBe('disconnected');
  });

  it('times out when no reply comes', async () => {
    server = await fakeSocket(helperPaths(box).socket, { state: () => null });
    const err = await helperRequest(helperPaths(box).socket, 'state', {}, { timeoutMs: 100 }).catch(
      (e: unknown) => e,
    );
    expect((err as HelperError).code).toBe('timeout');
  });
});

describe('probeHelper / connectHelper', () => {
  it('is exited with the exit record when no pid file exists', async () => {
    await writeFile(
      helperPaths(box).exit,
      JSON.stringify({ pid: 99, reason: 'saved', at: 'x', helperVersion: 'h' }),
    );
    const p = await probeHelper(box);
    expect(p.status).toBe('exited');
    expect(p.status === 'exited' && p.exit?.reason).toBe('saved');
    expect(await connectHelper(box)).toBeNull();
  });

  it('is running when the pid is alive and the socket answers with it', async () => {
    await writeFile(helperPaths(box).pid, `${String(process.pid)}\n`);
    server = await fakeSocket(helperPaths(box).socket, {
      state: ok({ pid: process.pid, phase: 'paused' }),
    });
    const p = await probeHelper(box);
    expect(p.status).toBe('running');
    const c = await connectHelper(box);
    expect(c?.pid).toBe(process.pid);
  });

  const isHelper = { isHelperPid: () => Promise.resolve(true) };

  it('is unresponsive when the socket answers for another pid (recycled pid)', async () => {
    await writeFile(helperPaths(box).pid, `${String(process.pid)}\n`);
    server = await fakeSocket(helperPaths(box).socket, { state: ok({ pid: 1, phase: 'running' }) });
    const p = await probeHelper(box, isHelper);
    expect(p.status).toBe('unresponsive');
  });

  it('is unresponsive when the helper process lives but nothing listens', async () => {
    await writeFile(helperPaths(box).pid, `${String(process.pid)}\n`);
    const p = await probeHelper(box, isHelper);
    expect(p.status).toBe('unresponsive');
    expect(p.status === 'unresponsive' && p.error.code).toBe('not_running');
  });

  it('is exited when the pid file names a live process that is not this box helper', async () => {
    // After a host reboot the pid file survives and its number can be anything: here, vitest.
    await writeFile(helperPaths(box).pid, `${String(process.pid)}\n`);
    const p = await probeHelper(box);
    expect(p.status).toBe('exited');
    expect(await isHelperPidFor(process.pid, box)).toBe(false);
  });
});

describe('spawnHelper and the process contract (fake binary, no VM)', () => {
  it('spawns detached, waits for running, and the helper survives on its own', async () => {
    const bin = await writeFakeBinary(box, 'ok');
    const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c.pid);
    const st = await c.state();
    expect(st.phase).toBe('running');
    expect(st.pid).toBe(c.pid);
    expect(isProcessAlive(c.pid)).toBe(true);
    // Its command line names the box dir, which is how a stale pid file is told apart.
    expect(await isHelperPidFor(c.pid, box)).toBe(true);
    expect(existsSync(helperPaths(box).log)).toBe(true);
    expect((await stat(helperPaths(box).log)).mode & 0o777).toBe(0o600);

    const again = await connectHelper(box);
    expect(again?.pid).toBe(c.pid);

    const err = await spawnHelper({ binary: bin, boxDir: box }).catch((e: unknown) => e);
    expect((err as HelperError).code).toBe('already_running');
  });

  it('save exits the helper and the next spawn restores', async () => {
    const bin = await writeFakeBinary(box, 'ok');
    const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c.pid);
    const r = await c.save();
    expect(r.bytes).toBe(1);
    expect(isProcessAlive(c.pid)).toBe(false);
    expect(existsSync(helperPaths(box).save)).toBe(true);

    const c2 = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c2.pid);
    expect((await c2.state()).bootedFrom).toBe('restore');
    expect(existsSync(helperPaths(box).save)).toBe(false);
  });

  it('stop runs the guest shutdown first and returns once the helper is gone', async () => {
    const bin = await writeFakeBinary(box, 'ok');
    const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c.pid);
    const out = await c.stop({ guestShutdown: () => c.request('poweroff') });
    expect(out.how).toBe('guest');
    expect(out.exit?.reason).toBe('guest_stopped');
    expect(isProcessAlive(c.pid)).toBe(false);
    expect(existsSync(helperPaths(box).socket)).toBe(false);
    expect(existsSync(helperPaths(box).pid)).toBe(false);
  });

  it('stop falls back to the stop request when the guest shutdown does nothing', async () => {
    const bin = await writeFakeBinary(box, 'ok');
    const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c.pid);
    const out = await c.stop({
      guestShutdown: () => Promise.reject(new Error('ssh: connection refused')),
      guestShutdownTimeoutMs: 200,
    });
    expect(out.how).toBe('requestStop');
    expect(isProcessAlive(c.pid)).toBe(false);
  });

  it('stop passes the request-stop timeout through to the forced stop', async () => {
    const bin = await writeFakeBinary(box, 'ignore-request-stop');
    const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c.pid);
    const out = await c.stop({ requestStopTimeoutMs: 150 });
    expect(out.how).toBe('force');
    expect(out.exit?.how).toBe('force');
  });

  it('surfaces the helper exit record code when the start fails', async () => {
    const bin = await writeFakeBinary(box, 'fail-limit');
    const err = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HelperError);
    expect((err as HelperError).code).toBe('vm_limit_exceeded');
    expect((err as HelperError).message).toContain('limit reached');
  });

  it('refuses a box dir whose socket path is too long', async () => {
    const long = join(box, 'x'.repeat(120));
    const err = await spawnHelper({ binary: '/bin/false', boxDir: long }).catch((e: unknown) => e);
    expect((err as HelperError).code).toBe('socket_path_too_long');
  });

  it('a stop on a helper that already exited resolves without a request', async () => {
    const c = new HelperClient(box, 999_999);
    const out = await c.stop();
    expect(out.how).toBe('already_stopped');
  });
});

describe('show, hide and screenshot (fake binary, no VM)', () => {
  it('opens a window once, focuses it on a second show, and the state reports it', async () => {
    const bin = await writeFakeBinary(box, 'ok');
    const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c.pid);
    expect(await c.state()).toMatchObject({ hasDisplay: true, windowOpen: false });

    const first = await c.show({ title: 'agentbox: smoke' });
    expect(first.opened).toBe(true);
    expect((first as ShowResult & { title?: string }).title).toBe('agentbox: smoke');
    const again = await c.show();
    expect(again.opened).toBe(false);
    expect(again.windowId).toBe(first.windowId);
    expect((again as ShowResult & { title?: string }).title).toBeNull();
    expect((await c.state()).windowOpen).toBe(true);
  });

  it("passes the box's web URL to show only when given", async () => {
    const bin = await writeFakeBinary(box, 'ok');
    const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c.pid);
    type Echo = ShowResult & { webUrl?: string | null };
    const url = 'https://vzo-abc.localhost';
    expect(((await c.show({ webUrl: url })) as Echo).webUrl).toBe(url);
    expect(((await c.show({ title: 't' })) as Echo).webUrl).toBeNull();
    // An empty string is sent: it clears the open window's button.
    expect(((await c.show({ webUrl: '' })) as Echo).webUrl).toBe('');
  });

  it('screenshots the open window to the given path', async () => {
    const bin = await writeFakeBinary(box, 'ok');
    const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c.pid);
    const shown = await c.show();
    const out = join(box, 'screen.png');
    const r = await c.screenshot(out);
    expect(r).toMatchObject({ path: out, windowId: shown.windowId, width: 960, height: 600 });
    expect(existsSync(out)).toBe(true);
  });

  it('screenshot fails with no_window when no window is open, and after hide', async () => {
    const bin = await writeFakeBinary(box, 'ok');
    const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c.pid);
    const before = await c.screenshot(join(box, 'a.png')).catch((e: unknown) => e);
    expect(before).toBeInstanceOf(HelperError);
    expect((before as HelperError).code).toBe('no_window');
    expect((before as HelperError).op).toBe('screenshot');

    await c.show();
    expect(await c.hide()).toEqual({ closed: true });
    expect(await c.hide()).toEqual({ closed: false });
    const after = await c.screenshot(join(box, 'b.png')).catch((e: unknown) => e);
    expect((after as HelperError).code).toBe('no_window');
    expect((await c.state()).windowOpen).toBe(false);
    // Closing the window does not stop the VM.
    expect(isProcessAlive(c.pid)).toBe(true);
    expect((await c.state()).phase).toBe('running');
  });

  it('show fails with no_display on a headless VM', async () => {
    const bin = await writeFakeBinary(box, 'headless');
    const c = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 });
    spawned.push(c.pid);
    expect((await c.state()).hasDisplay).toBe(false);
    const err = await c.show().catch((e: unknown) => e);
    expect((err as HelperError).code).toBe('no_display');
  });

  it('sends the screenshot path over the socket', async () => {
    let seen: Record<string, unknown> | undefined;
    server = await fakeSocket(helperPaths(box).socket, {
      screenshot: (req) => {
        seen = req;
        return new Promise((res) =>
          setTimeout(
            () => res({ ok: true, result: { path: req.path, bytes: 10, windowId: 7 } }),
            50,
          ),
        );
      },
    });
    const c = new HelperClient(box, process.pid);
    const r = await c.screenshot('/tmp/x.png');
    expect(seen).toMatchObject({ op: 'screenshot', path: '/tmp/x.png' });
    expect(r.windowId).toBe(7);
  });
});

describe('writeVmConfig', () => {
  it('writes vm.json 0600', async () => {
    await writeVmConfig(box, {
      version: 1,
      kind: 'linux',
      cpus: 4,
      memoryMiB: 8192,
      disks: [{ path: 'disk.raw' }, { path: 'seed.iso', readOnly: true }],
      hostname: 'ab-test',
    });
    const p = helperPaths(box).config;
    expect((await stat(p)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(p, 'utf8'))).toMatchObject({ cpus: 4, hostname: 'ab-test' });
  });
});

describe('memory', () => {
  it('reads the VM footprint over the socket', async () => {
    let seen: Record<string, unknown> | undefined;
    server = await fakeSocket(helperPaths(box).socket, {
      memory: (req) => {
        seen = req;
        return { ok: true, result: { configuredMiB: 8192, vmPid: 42, footprintMiB: 2900 } };
      },
    });
    const c = new HelperClient(box, process.pid);
    expect(await c.memory()).toMatchObject({ configuredMiB: 8192, vmPid: 42, footprintMiB: 2900 });
    expect(seen).toMatchObject({ op: 'memory' });
  });
});
