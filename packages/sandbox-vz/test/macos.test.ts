import { existsSync } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server as NetServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HelperClient,
  HelperError,
  assertMacOSGuestHost,
  downloadIpsw,
  helperPaths,
  installMacOS,
  ipswDir,
  latestSupportedIpsw,
  macosPaths,
  parseInstallEvent,
  spawnHelper,
  writeVmConfig,
  type InstallEvent,
} from '../src/index.js';
import { writeFakeInstaller } from './fake-installer.js';
import { fakeSocket, tempBoxDir, writeFakeBinary } from './fake-helper.js';

let box: string;
let http: Server | null = null;
let sock: NetServer | null = null;

beforeEach(async () => {
  box = await tempBoxDir();
});

afterEach(async () => {
  if (http) {
    http.closeAllConnections();
    await new Promise((r) => http!.close(r));
  }
  if (sock) await new Promise((r) => sock!.close(r));
  http = null;
  sock = null;
  await rm(box, { recursive: true, force: true });
});

describe('host gate', () => {
  it('refuses hosts older than macOS 27 with unsupported_host', () => {
    for (const v of ['26.5', '15.7.1', '']) {
      let err: unknown;
      try {
        assertMacOSGuestHost(v);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(HelperError);
      expect((err as HelperError).code).toBe('unsupported_host');
      expect((err as HelperError).message).toMatch(/macOS 27 or later/);
    }
  });

  it('accepts macOS 27 and later', () => {
    expect(() => assertMacOSGuestHost('27.0')).not.toThrow();
    expect(() => assertMacOSGuestHost('27.2.1')).not.toThrow();
    expect(() => assertMacOSGuestHost('28.1')).not.toThrow();
  });
});

describe('paths', () => {
  it('names the macOS platform files in the box dir and the shared IPSW dir', () => {
    expect(macosPaths('/b')).toEqual({
      hardwareModel: '/b/hardware-model',
      auxStorage: '/b/aux.img',
      machineId: '/b/machine-id',
      mac: '/b/mac',
      provisioned: '/b/provisioned',
      disk: '/b/disk.raw',
    });
    expect(ipswDir('/h')).toBe('/h/.agentbox/vz/ipsw');
  });
});

describe('parseInstallEvent', () => {
  it('parses event lines and skips everything else', () => {
    expect(parseInstallEvent('{"event":"progress","percent":42}')).toEqual({
      event: 'progress',
      percent: 42,
    });
    expect(parseInstallEvent('[2026-12-06T00:00:00Z] install 42%')).toBeNull();
    expect(parseInstallEvent('{"percent":42}')).toBeNull();
    expect(parseInstallEvent('{not json')).toBeNull();
  });
});

describe('installMacOS (fake helper)', () => {
  it('passes the disk options, reports each event and resolves with done', async () => {
    const bin = await writeFakeInstaller(box, 'ok');
    const seen: InstallEvent[] = [];
    const done = await installMacOS({
      binary: bin,
      ipsw: '/x/macos.ipsw',
      boxDir: join(box, 'm1'),
      diskGiB: 80,
      diskPath: 'root.raw',
      onEvent: (e) => seen.push(e),
    });
    expect(JSON.parse(await readFile(join(box, 'argv.json'), 'utf8'))).toEqual([
      'install-macos',
      '/x/macos.ipsw',
      join(box, 'm1'),
      '--disk',
      'root.raw',
      '--disk-gib',
      '80',
    ]);
    expect(seen.map((e) => e.event)).toEqual([
      'image',
      'progress',
      'progress',
      'progress',
      'progress',
      'done',
    ]);
    expect(seen.filter((e) => e.event === 'progress').map((e) => e.percent)).toEqual([
      0, 16, 50, 100,
    ]);
    expect(done).toMatchObject({ event: 'done', build: '26B131', osVersion: '27.2.1', ms: 1234 });
  });

  it('rejects with the code of the error event', async () => {
    const bin = await writeFakeInstaller(box, 'error-event');
    const err = await installMacOS({ binary: bin, ipsw: '/x', boxDir: box }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HelperError);
    expect((err as HelperError).code).toBe('ipsw_unsupported');
    expect((err as HelperError).message).toContain('cannot install it');
  });

  it('rejects with install_failed and the stderr tail when the helper dies without an event', async () => {
    const bin = await writeFakeInstaller(box, 'crash');
    const err = await installMacOS({ binary: bin, ipsw: '/x', boxDir: box }).catch(
      (e: unknown) => e,
    );
    expect((err as HelperError).code).toBe('install_failed');
    expect((err as HelperError).message).toContain('boom: unexpected');
  });

  it('aborting sends SIGTERM and surfaces the cancelled event', async () => {
    const bin = await writeFakeInstaller(box, 'slow');
    const ac = new AbortController();
    const p = installMacOS({
      binary: bin,
      ipsw: '/x',
      boxDir: box,
      signal: ac.signal,
      onEvent: (e) => {
        if (e.event === 'progress') ac.abort();
      },
    }).catch((e: unknown) => e);
    const err = await p;
    expect((err as HelperError).code).toBe('cancelled');
  });

  it('reports start_failed when the binary cannot run', async () => {
    const err = await installMacOS({
      binary: join(box, 'missing'),
      ipsw: '/x',
      boxDir: box,
    }).catch((e: unknown) => e);
    expect((err as HelperError).code).toBe('start_failed');
  });
});

describe('latestSupportedIpsw (fake helper)', () => {
  it('returns the catalog entry without the event tag', async () => {
    const bin = await writeFakeInstaller(box, 'ok');
    expect(await latestSupportedIpsw(bin)).toEqual({
      url: 'https://updates.example/macos.ipsw',
      build: '26B131',
      osVersion: '27.2.1',
      supported: true,
      minimumCPUs: 2,
      minimumMemoryMiB: 4096,
    });
  });

  it('rejects with the helper error code', async () => {
    const bin = await writeFakeInstaller(box, 'error-event');
    const err = await latestSupportedIpsw(bin).catch((e: unknown) => e);
    expect((err as HelperError).code).toBe('ipsw_fetch_failed');
  });
});

describe('macOS helper state and slots', () => {
  it('reports a macOS VM as holding a slot', async () => {
    await writeFile(helperPaths(box).pid, `${String(process.pid)}\n`);
    sock = await fakeSocket(helperPaths(box).socket, {
      slots: () => ({
        ok: true,
        result: { kind: 'macos', holdsMacOSSlot: true, macOSSlotLimit: 2 },
      }),
      state: () => ({
        ok: true,
        result: { pid: process.pid, kind: 'macos', phase: 'running', provisioned: true },
      }),
    });
    const c = new HelperClient(box, process.pid);
    expect(await c.slots()).toEqual({ kind: 'macos', holdsMacOSSlot: true, macOSSlotLimit: 2 });
    const st = await c.state();
    expect(st.kind).toBe('macos');
    expect(st.provisioned).toBe(true);
  });

  it('a start refused for the slot limit rejects with vm_limit_exceeded and its message', async () => {
    const bin = await writeFakeBinary(box, 'fail-limit');
    const err = await spawnHelper({ binary: bin, boxDir: box, readyTimeoutMs: 5_000 }).catch(
      (e: unknown) => e,
    );
    expect((err as HelperError).code).toBe('vm_limit_exceeded');
    expect((err as HelperError).message).toContain('limit reached');
  });

  it('writes a macOS vm.json with the provisioning block', async () => {
    await writeVmConfig(box, {
      version: 1,
      kind: 'macos',
      cpus: 4,
      memoryMiB: 8192,
      disks: [{ path: 'disk.raw' }],
      provision: { username: 'vscode', passwordFile: 'provision.pw' },
      display: { widthPixels: 1920, heightPixels: 1200 },
    });
    expect(JSON.parse(await readFile(helperPaths(box).config, 'utf8'))).toMatchObject({
      kind: 'macos',
      provision: { username: 'vscode', passwordFile: 'provision.pw' },
    });
  });
});

/** A range-capable file server. `cutAfter` drops the first full response after N bytes. */
async function serveBytes(
  body: Buffer,
  opts: { cutAfter?: number; ignoreRange?: boolean } = {},
): Promise<{ url: string; ranges: (string | undefined)[] }> {
  const ranges: (string | undefined)[] = [];
  let cut = opts.cutAfter;
  http = createServer((req, res) => {
    ranges.push(req.headers.range);
    const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
    if (m && !opts.ignoreRange) {
      const start = Number(m[1]);
      if (start >= body.length) {
        res.writeHead(416, { 'content-range': `bytes */${String(body.length)}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'content-length': String(body.length - start),
        'content-range': `bytes ${String(start)}-${String(body.length - 1)}/${String(body.length)}`,
      });
      res.end(body.subarray(start));
      return;
    }
    res.writeHead(200, { 'content-length': String(body.length) });
    if (cut !== undefined) {
      const n = cut;
      cut = undefined;
      res.write(body.subarray(0, n), () => res.destroy());
      return;
    }
    res.end(body);
  });
  await new Promise<void>((r) => http!.listen(0, '127.0.0.1', r));
  const { port } = http.address() as AddressInfo;
  return { url: `http://127.0.0.1:${String(port)}/macos.ipsw`, ranges };
}

describe('downloadIpsw', () => {
  const body = Buffer.alloc(3 << 20, 7);
  body.write('head', 0);
  body.write('tail', body.length - 4);

  it('downloads to .part and renames when complete', async () => {
    const { url } = await serveBytes(body);
    const dest = join(box, 'ipsw', 'macos.ipsw');
    const r = await downloadIpsw({ url, dest });
    expect(r).toMatchObject({ path: dest, bytes: body.length, resumedFrom: 0 });
    expect((await readFile(dest)).equals(body)).toBe(true);
    expect(existsSync(`${dest}.part`)).toBe(false);
  });

  it('resumes an interrupted download with a Range request', async () => {
    const { url, ranges } = await serveBytes(body, { cutAfter: 1 << 20 });
    const dest = join(box, 'macos.ipsw');
    const first = await downloadIpsw({ url, dest }).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(Error);
    const partial = (await stat(`${dest}.part`)).size;
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(body.length);

    const progress: number[] = [];
    const r = await downloadIpsw({ url, dest, onProgress: (p) => progress.push(p.bytes) });
    expect(r.resumedFrom).toBe(partial);
    expect(ranges.at(-1)).toBe(`bytes=${String(partial)}-`);
    expect((await readFile(dest)).equals(body)).toBe(true);
    expect(progress.at(-1)).toBe(body.length);
  });

  it('starts over when the server ignores the range', async () => {
    const { url } = await serveBytes(body, { ignoreRange: true });
    const dest = join(box, 'macos.ipsw');
    await writeFile(`${dest}.part`, Buffer.from('stale bytes'));
    const r = await downloadIpsw({ url, dest });
    expect(r.bytes).toBe(body.length);
    expect((await readFile(dest)).equals(body)).toBe(true);
  });

  it('finishes a .part that is already complete (416)', async () => {
    const { url } = await serveBytes(body);
    const dest = join(box, 'macos.ipsw');
    await writeFile(`${dest}.part`, body);
    const r = await downloadIpsw({ url, dest });
    expect(r.bytes).toBe(body.length);
    expect(existsSync(dest)).toBe(true);
    expect(existsSync(`${dest}.part`)).toBe(false);
  });

  it('returns a finished download without fetching', async () => {
    const dest = join(box, 'macos.ipsw');
    await writeFile(dest, body);
    const r = await downloadIpsw({
      url: 'http://127.0.0.1:1/never',
      dest,
      fetchImpl: () => Promise.reject(new Error('fetched')),
    });
    expect(r.bytes).toBe(body.length);
  });

  it('fails on an HTTP error', async () => {
    http = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => http!.listen(0, '127.0.0.1', r));
    const { port } = http.address() as AddressInfo;
    const err = await downloadIpsw({
      url: `http://127.0.0.1:${String(port)}/x`,
      dest: join(box, 'x.ipsw'),
    }).catch((e: unknown) => e);
    expect((err as HelperError).code).toBe('download_failed');
  });
});
