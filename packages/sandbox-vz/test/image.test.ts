import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureUbuntuRaw,
  parseQcow2Header,
  qcow2ToRaw,
  shaFromSums,
  UBUNTU_IMAGE_FILE,
  vzImagesDir,
} from '../src/index.js';

const CLUSTER_BITS = 16;
const CS = 2 ** CLUSTER_BITS;

/**
 * A 4-cluster qcow2 v3: cluster 0 plain data, 1 unallocated, 2 a v3 zero cluster, 3 compressed.
 * Layout: header | L1 | L2 | data | compressed stream.
 */
function syntheticQcow2(): { image: Buffer; expected: Buffer } {
  const size = 4 * CS;
  const plain = Buffer.alloc(CS, 0);
  plain.fill(0xab, 0, 1000);
  const text = Buffer.alloc(CS, 0);
  Buffer.from('agentbox vz qcow2 '.repeat(2000)).copy(text);
  const comp = deflateRawSync(text);

  const img = Buffer.alloc(4 * CS + comp.length, 0);
  img.writeUInt32BE(0x514649fb, 0);
  img.writeUInt32BE(3, 4);
  img.writeUInt32BE(CLUSTER_BITS, 20);
  img.writeBigUInt64BE(BigInt(size), 24);
  img.writeUInt32BE(1, 36); // l1 size
  img.writeBigUInt64BE(BigInt(CS), 40); // l1 offset
  img.writeUInt32BE(104, 100); // header length
  img.writeBigUInt64BE(BigInt(2 * CS) | (1n << 63n), CS); // L1[0] -> L2
  const l2 = 2 * CS;
  img.writeBigUInt64BE(BigInt(3 * CS) | (1n << 63n), l2); // plain
  img.writeBigUInt64BE(0n, l2 + 8); // unallocated
  img.writeBigUInt64BE(1n, l2 + 16); // zero cluster
  const x = BigInt(62 - (CLUSTER_BITS - 8));
  const extraSectors = BigInt(Math.ceil(comp.length / 512) - 1);
  img.writeBigUInt64BE((1n << 62n) | (extraSectors << x) | BigInt(4 * CS), l2 + 24);
  plain.copy(img, 3 * CS);
  comp.copy(img, 4 * CS);

  const expected = Buffer.alloc(size, 0);
  plain.copy(expected, 0);
  text.copy(expected, 3 * CS);
  return { image: img, expected };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vzi-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('qcow2ToRaw', () => {
  it('converts plain, unallocated, zero and compressed clusters', async () => {
    const { image, expected } = syntheticQcow2();
    await writeFile(join(dir, 'a.img'), image);
    const r = await qcow2ToRaw(join(dir, 'a.img'), join(dir, 'a.raw'));
    expect(r).toEqual({ size: 4 * CS, written: 2 * CS });
    expect((await readFile(join(dir, 'a.raw'))).equals(expected)).toBe(true);
  });

  it('refuses what it cannot convert', () => {
    const { image } = syntheticQcow2();
    const head = Buffer.from(image.subarray(0, 112));
    expect(parseQcow2Header(head)).toMatchObject({ version: 3, clusterBits: 16, l1Size: 1 });
    expect(() => parseQcow2Header(Buffer.alloc(112))).toThrow(/not a qcow2/);
    const backing = Buffer.from(head);
    backing.writeBigUInt64BE(512n, 8);
    expect(() => parseQcow2Header(backing)).toThrow(/backing file/);
    const enc = Buffer.from(head);
    enc.writeUInt32BE(1, 32);
    expect(() => parseQcow2Header(enc)).toThrow(/encrypted/);
    const feat = Buffer.from(head);
    feat.writeBigUInt64BE(2n, 72);
    expect(() => parseQcow2Header(feat)).toThrow(/incompatible/);
    const dirty = Buffer.from(head);
    dirty.writeBigUInt64BE(1n, 72);
    expect(() => parseQcow2Header(dirty)).not.toThrow();
  });
});

describe('shaFromSums', () => {
  it('finds the file in both SHA256SUMS spellings', () => {
    const a = 'a'.repeat(64);
    const b = 'b'.repeat(64);
    const sums = `${a} *other.img\n${b}  ${UBUNTU_IMAGE_FILE}\n`;
    expect(shaFromSums(sums, UBUNTU_IMAGE_FILE)).toBe(b);
    expect(shaFromSums(`${a} *${UBUNTU_IMAGE_FILE}`, UBUNTU_IMAGE_FILE)).toBe(a);
    expect(shaFromSums(sums, 'missing.img')).toBeNull();
  });
});

describe('ensureUbuntuRaw', () => {
  function fakeFetch(image: Buffer, sha: string, calls: string[]): typeof fetch {
    return (async (input: URL | string) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('SHA256SUMS')) return new Response(`${sha} *${UBUNTU_IMAGE_FILE}\n`);
      return new Response(image, { headers: { 'content-length': String(image.length) } });
    }) as typeof fetch;
  }

  it('downloads, verifies, converts once, then serves the cached raw', async () => {
    const { image, expected } = syntheticQcow2();
    const sha = createHash('sha256').update(image).digest('hex');
    const calls: string[] = [];
    const first = await ensureUbuntuRaw({ home: dir, fetchImpl: fakeFetch(image, sha, calls) });
    expect(first.fetched).toBe(true);
    expect(first.sha256).toBe(sha);
    expect(first.path).toBe(join(vzImagesDir(dir), `noble-arm64-${sha.slice(0, 16)}.raw`));
    expect((await readFile(first.path)).equals(expected)).toBe(true);
    // Only the raw is kept.
    expect(await readdir(vzImagesDir(dir))).toEqual([`noble-arm64-${sha.slice(0, 16)}.raw`]);

    const again = await ensureUbuntuRaw({ home: dir, fetchImpl: fakeFetch(image, sha, calls) });
    expect(again).toEqual({ path: first.path, sha256: sha, fetched: false });
    expect(calls.filter((u) => u.endsWith(UBUNTU_IMAGE_FILE))).toHaveLength(1);
  });

  it('refuses an image whose checksum does not match', async () => {
    const { image } = syntheticQcow2();
    await expect(
      ensureUbuntuRaw({ home: dir, fetchImpl: fakeFetch(image, 'c'.repeat(64), []) }),
    ).rejects.toThrow(/checksum mismatch/);
    expect(await readdir(vzImagesDir(dir))).toEqual([]);
  });

  it('offline, falls back to the newest cached raw, and fails without one', async () => {
    const offline = (async () => {
      throw new Error('ENOTFOUND');
    }) as typeof fetch;
    await expect(ensureUbuntuRaw({ home: dir, fetchImpl: offline })).rejects.toThrow(/ENOTFOUND/);
    const cached = join(vzImagesDir(dir), `noble-arm64-${'d'.repeat(16)}.raw`);
    await writeFile(cached, 'raw');
    const lines: string[] = [];
    const r = await ensureUbuntuRaw({ home: dir, fetchImpl: offline, log: (l) => lines.push(l) });
    expect(r).toEqual({ path: cached, sha256: 'd'.repeat(16), fetched: false });
    expect(existsSync(cached)).toBe(true);
    expect(lines.join('\n')).toMatch(/using the cached/);
  });
});
