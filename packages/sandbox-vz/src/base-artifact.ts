/**
 * The published form of a vz base disk (plan Phase 9): an OCI artifact whose layers are the
 * disk's non-zero 64 MiB chunks, each zstd-compressed on its own, and whose config is the chunk
 * map plus the prepared-state metadata.
 *
 * Why this shape. A base is a 32 GB sparse raw disk holding about 3.5 GB of data. One zstd stream
 * of it would make the client inflate 28 GB of zeros and give it nothing to resume or verify but
 * the whole. Fixed chunks give each part its own digest (the registry's integrity check, and the
 * unit a download resumes and retries), let all-zero chunks be left out entirely, and let the
 * pull write each chunk at its offset, skipping zero blocks, so the disk lands sparse on APFS.
 * 64 MiB keeps a part small enough to retry cheaply and few enough (about 60 for an Ubuntu base)
 * that the manifest and the request count stay small. zstd because node has it built in (22.15+),
 * it inflates at well over 1 GB/s, and it compresses a disk image better than gzip.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import type { FileManifest } from '@agentbox/sandbox-core';
import {
  OCI_MANIFEST_TYPE,
  RegistryClient,
  RegistryError,
  type OciDescriptor,
  type OciManifest,
  type RegistryAuth,
} from './registry.js';

export const VZ_BASE_ARTIFACT_TYPE = 'application/vnd.agentbox.vz-base.v1';
export const VZ_BASE_CONFIG_TYPE = 'application/vnd.agentbox.vz-base.config.v1+json';
export const VZ_DISK_CHUNK_TYPE = 'application/vnd.agentbox.vz-disk.chunk.v1+zstd';
export const VZ_CHUNK_BYTES = 64 * 1024 * 1024;
/** Zero runs this long or longer are left as holes when a chunk is written back. */
const SPARSE_BLOCK = 4096;
const ZERO_BLOCK = Buffer.alloc(SPARSE_BLOCK);

export interface VzBaseChunk {
  /** Byte offset in the disk; a multiple of `chunkBytes`. */
  offset: number;
  /** Raw bytes the chunk covers (the last one may be short). */
  length: number;
  /** sha256 of the raw bytes, checked after inflating. */
  rawSha256: string;
  /** The layer holding it: `sha256:<hex>` of the compressed bytes. */
  digest: string;
  /** Compressed size. */
  size: number;
}

export interface VzBaseArtifactMeta {
  provider: string;
  /** The full base fingerprint; the tag carries its first 16 hex. */
  contextSha256: string;
  files?: FileManifest;
  /** sha256 of the Ubuntu cloud image the disk was built from. */
  imageSha256?: string;
}

export interface VzBaseArtifactConfig extends VzBaseArtifactMeta {
  schema: 1;
  /** Apparent size of the disk. */
  diskBytes: number;
  chunkBytes: number;
  chunks: VzBaseChunk[];
  createdAt: string;
}

function hasZstd(): boolean {
  return typeof zlib.zstdCompress === 'function' && typeof zlib.zstdDecompress === 'function';
}

/** The node this runs on can inflate a published base (zstd is in node 22.15 and later). */
export function canUnpackVzBase(): boolean {
  return hasZstd();
}

function zstdCompress(buf: Buffer, level: number): Promise<Buffer> {
  return new Promise((res, rej) => {
    zlib.zstdCompress(
      buf,
      { params: { [zlib.constants.ZSTD_c_compressionLevel]: level } },
      (err, out) => (err ? rej(err) : res(out)),
    );
  });
}

function zstdDecompress(buf: Buffer): Promise<Buffer> {
  return new Promise((res, rej) => {
    zlib.zstdDecompress(buf, (err, out) => (err ? rej(err) : res(out)));
  });
}

function sha256(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function isAllZero(buf: Buffer): boolean {
  for (let off = 0; off < buf.length; off += SPARSE_BLOCK) {
    const end = Math.min(off + SPARSE_BLOCK, buf.length);
    if (buf.compare(ZERO_BLOCK, 0, end - off, off, end) !== 0) return false;
  }
  return true;
}

/**
 * Write `buf` at `position`, leaving every all-zero 4 KiB block as a hole (the file must already
 * be sized and zero there, as a fresh truncated file is). Returns the bytes actually written.
 */
export async function writeSparse(fh: FileHandle, buf: Buffer, position: number): Promise<number> {
  let written = 0;
  let runStart = -1;
  const flush = async (end: number) => {
    if (runStart < 0) return;
    await fh.write(buf, runStart, end - runStart, position + runStart);
    written += end - runStart;
    runStart = -1;
  };
  for (let off = 0; off < buf.length; off += SPARSE_BLOCK) {
    const end = Math.min(off + SPARSE_BLOCK, buf.length);
    const zero = buf.compare(ZERO_BLOCK, 0, end - off, off, end) === 0;
    if (zero) await flush(off);
    else if (runStart < 0) runStart = off;
  }
  await flush(buf.length);
  return written;
}

/** Run `fn` over `items` with at most `limit` in flight; rejects on the first failure. */
async function pool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}

// ---------------------------------------------------------------------------------------------
// Pack and push (CI)

export interface PackVzBaseOptions {
  disk: string;
  /** An OCI image layout dir (`oci-layout`, `index.json`, `blobs/sha256/`), created fresh. */
  outDir: string;
  meta: VzBaseArtifactMeta;
  /** zstd level. Default 19: about 7% smaller than 12 on a disk image, inflates as fast; CI pays the time once. */
  level?: number;
  concurrency?: number;
  chunkBytes?: number;
  onLog?: (line: string) => void;
}

export interface PackVzBaseResult {
  manifest: OciManifest;
  chunks: number;
  compressedBytes: number;
}

export async function packVzBase(opts: PackVzBaseOptions): Promise<PackVzBaseResult> {
  if (!hasZstd()) throw new Error('vz: packing a base needs node 22.15 or later (zlib zstd)');
  const chunkBytes = opts.chunkBytes ?? VZ_CHUNK_BYTES;
  const level = opts.level ?? 19;
  const log = opts.onLog ?? (() => {});
  const blobs = join(opts.outDir, 'blobs', 'sha256');
  await rm(opts.outDir, { recursive: true, force: true });
  await mkdir(blobs, { recursive: true });

  const diskBytes = (await stat(opts.disk)).size;
  const offsets: number[] = [];
  for (let off = 0; off < diskBytes; off += chunkBytes) offsets.push(off);
  const chunks: VzBaseChunk[] = [];
  const fh = await open(opts.disk, 'r');
  try {
    let done = 0;
    await pool(offsets, opts.concurrency ?? Math.min(4, cpus().length), async (offset) => {
      const length = Math.min(chunkBytes, diskBytes - offset);
      const raw = Buffer.alloc(length);
      const { bytesRead } = await fh.read(raw, 0, length, offset);
      if (bytesRead !== length) throw new Error(`vz: short read at ${String(offset)}`);
      done++;
      if (isAllZero(raw)) return;
      const packed = await zstdCompress(raw, level);
      const hex = sha256(packed);
      await writeFile(join(blobs, hex), packed);
      chunks.push({
        offset,
        length,
        rawSha256: sha256(raw),
        digest: `sha256:${hex}`,
        size: packed.length,
      });
      if (chunks.length % 10 === 0) {
        log(
          `packed ${String(chunks.length)} chunks (${String(done)}/${String(offsets.length)} read)`,
        );
      }
    });
  } finally {
    await fh.close();
  }
  chunks.sort((a, b) => a.offset - b.offset);

  const config: VzBaseArtifactConfig = {
    schema: 1,
    ...opts.meta,
    diskBytes,
    chunkBytes,
    chunks,
    createdAt: new Date().toISOString(),
  };
  const configJson = Buffer.from(`${JSON.stringify(config)}\n`);
  const configHex = sha256(configJson);
  await writeFile(join(blobs, configHex), configJson);
  const manifest: OciManifest = {
    schemaVersion: 2,
    mediaType: OCI_MANIFEST_TYPE,
    artifactType: VZ_BASE_ARTIFACT_TYPE,
    config: {
      mediaType: VZ_BASE_CONFIG_TYPE,
      digest: `sha256:${configHex}`,
      size: configJson.length,
    },
    layers: chunks.map((c) => ({
      mediaType: VZ_DISK_CHUNK_TYPE,
      digest: c.digest,
      size: c.size,
      annotations: { 'sh.agent-box.vz.offset': String(c.offset) },
    })),
    annotations: {
      'org.opencontainers.image.created': config.createdAt,
      'sh.agent-box.vz.provider': opts.meta.provider,
      'sh.agent-box.vz.fingerprint': opts.meta.contextSha256,
    },
  };
  const manifestJson = Buffer.from(JSON.stringify(manifest));
  const manifestHex = sha256(manifestJson);
  await writeFile(join(blobs, manifestHex), manifestJson);
  await writeFile(join(opts.outDir, 'oci-layout'), '{"imageLayoutVersion":"1.0.0"}\n');
  await writeFile(
    join(opts.outDir, 'index.json'),
    `${JSON.stringify({
      schemaVersion: 2,
      manifests: [
        {
          mediaType: OCI_MANIFEST_TYPE,
          artifactType: VZ_BASE_ARTIFACT_TYPE,
          digest: `sha256:${manifestHex}`,
          size: manifestJson.length,
        },
      ],
    })}\n`,
  );
  return {
    manifest,
    chunks: chunks.length,
    compressedBytes: chunks.reduce((n, c) => n + c.size, 0),
  };
}

/** Push an OCI layout dir written by `packVzBase` to `ref`, skipping blobs already there. */
export async function pushOciLayout(opts: {
  dir: string;
  ref: string;
  auth?: RegistryAuth;
  concurrency?: number;
  onLog?: (line: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const log = opts.onLog ?? (() => {});
  const { client, tag } = RegistryClient.forRef(opts.ref, {
    push: true,
    ...(opts.auth ? { auth: opts.auth } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  const index = JSON.parse(await readFile(join(opts.dir, 'index.json'), 'utf8')) as {
    manifests: OciDescriptor[];
  };
  const top = index.manifests[0];
  if (!top) throw new Error(`vz: ${opts.dir}/index.json lists no manifest`);
  const blobPath = (digest: string) =>
    join(opts.dir, 'blobs', 'sha256', digest.replace(/^sha256:/, ''));
  const manifestJson = await readFile(blobPath(top.digest), 'utf8');
  const manifest = JSON.parse(manifestJson) as OciManifest;
  let pushed = 0;
  await pool([manifest.config, ...manifest.layers], opts.concurrency ?? 4, async (d) => {
    if (await client.blobExists(d.digest)) return;
    const data = await readFile(blobPath(d.digest));
    if (`sha256:${sha256(data)}` !== d.digest)
      throw new Error(`vz: blob ${d.digest} is corrupt on disk`);
    await client.pushBlob(d.digest, data);
    pushed++;
  });
  await client.putManifest(tag, manifestJson);
  log(`pushed ${opts.ref} (${String(pushed)} new blobs of ${String(manifest.layers.length + 1)})`);
}

export async function manifestExists(opts: {
  ref: string;
  auth?: RegistryAuth;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const { client, tag } = RegistryClient.forRef(opts.ref, {
    ...(opts.auth ? { auth: opts.auth } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  return client.manifestExists(tag);
}

// ---------------------------------------------------------------------------------------------
// Pull (the hub on the Mac)

/** Checks a config against its manifest and the fingerprint asked for; throws on any mismatch. */
export function validateArtifact(
  manifest: OciManifest,
  config: VzBaseArtifactConfig,
  want: { provider: string; contextSha256: string },
): void {
  if (manifest.config.mediaType !== VZ_BASE_CONFIG_TYPE) {
    throw new Error(`vz: not a vz base artifact (config ${manifest.config.mediaType})`);
  }
  if (config.schema !== 1) throw new Error(`vz: base artifact schema ${String(config.schema)}`);
  if (config.provider !== want.provider) {
    throw new Error(`vz: the artifact holds a ${config.provider} base, not ${want.provider}`);
  }
  if (config.contextSha256 !== want.contextSha256) {
    throw new Error(
      `vz: the artifact was built from ${config.contextSha256.slice(0, 16)}, not ${want.contextSha256.slice(0, 16)}`,
    );
  }
  const layers = new Map(manifest.layers.map((l) => [l.digest, l]));
  if (!Number.isSafeInteger(config.diskBytes) || config.diskBytes <= 0) {
    throw new Error('vz: the artifact gives no disk size');
  }
  if (!Number.isSafeInteger(config.chunkBytes) || config.chunkBytes <= 0) {
    throw new Error('vz: the artifact gives no part size');
  }
  let end = 0;
  for (const c of config.chunks) {
    const layer = layers.get(c.digest);
    // The digest names the blob's file in the staging dir.
    if (!/^sha256:[0-9a-f]{64}$/.test(c.digest)) {
      throw new Error(`vz: chunk at ${String(c.offset)} has a malformed digest`);
    }
    if (!layer || layer.size !== c.size || layer.mediaType !== VZ_DISK_CHUNK_TYPE) {
      throw new Error(`vz: chunk at ${String(c.offset)} names no layer of the manifest`);
    }
    if (
      c.offset < end ||
      c.offset % config.chunkBytes !== 0 ||
      c.length <= 0 ||
      c.length > config.chunkBytes ||
      c.offset + c.length > config.diskBytes ||
      !/^[0-9a-f]{64}$/.test(c.rawSha256)
    ) {
      throw new Error(`vz: chunk at ${String(c.offset)} is out of place`);
    }
    end = c.offset + c.length;
  }
}

export interface PullVzBaseOptions {
  ref: string;
  provider: string;
  contextSha256: string;
  /** Where blobs are kept between attempts, so an interrupted pull resumes. */
  stagingDir: string;
  /** The disk to write (`<base dir>/disk.raw`); written as `<disk>.part`, then renamed. */
  disk: string;
  auth?: RegistryAuth;
  concurrency?: number;
  onLog?: (line: string) => void;
  fetchImpl?: typeof fetch;
}

export type PullVzBaseResult =
  | {
      status: 'pulled';
      config: VzBaseArtifactConfig;
      downloadedBytes: number;
      writtenBytes: number;
    }
  | { status: 'missing'; reason: string };

/**
 * Pull the base `ref` names into `disk`. `missing` when the registry has no such artifact (or
 * will not show it without credentials); throws on anything else, including a corrupt download.
 * Downloaded blobs stay in `stagingDir` until the disk is complete, so a retry resumes.
 */
export async function pullVzBase(opts: PullVzBaseOptions): Promise<PullVzBaseResult> {
  if (!hasZstd()) {
    return { status: 'missing', reason: 'this node has no zstd (node 22.15 or later needed)' };
  }
  const log = opts.onLog ?? (() => {});
  const { client, tag } = RegistryClient.forRef(opts.ref, {
    ...(opts.auth ? { auth: opts.auth } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  let found: Awaited<ReturnType<RegistryClient['getManifest']>>;
  try {
    found = await client.getManifest(tag);
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 401 || status === 403) {
      return {
        status: 'missing',
        reason: `the registry refused an anonymous read (HTTP ${String(status)})`,
      };
    }
    throw err;
  }
  if (!found) return { status: 'missing', reason: `${opts.ref} is not published` };
  const { manifest } = found;

  await mkdir(opts.stagingDir, { recursive: true });
  const configBuf = await fetchBlobToMemory(client, manifest.config);
  const config = JSON.parse(configBuf.toString('utf8')) as VzBaseArtifactConfig;
  validateArtifact(manifest, config, {
    provider: opts.provider,
    contextSha256: opts.contextSha256,
  });

  // Identical chunks (ext4 lays out some blocks the same way in several places) share a layer:
  // each digest is downloaded once.
  const unique = [...new Map(config.chunks.map((c) => [c.digest, c])).values()];
  const total = unique.reduce((n, c) => n + c.size, 0);
  log(
    `downloading ${String(unique.length)} parts, ${mib(total)} compressed, for a ${gib(config.diskBytes)} disk`,
  );
  let downloaded = 0;
  let got = 0;
  let nextReport = 0.1;
  await pool(unique, opts.concurrency ?? 4, async (c) => {
    const n = await fetchBlobResumable(client, c.digest, c.size, opts.stagingDir);
    downloaded += n;
    got += c.size;
    if (got / total >= nextReport) {
      log(`downloaded ${String(Math.round((got / total) * 100))}% of ${mib(total)}`);
      nextReport = Math.floor((got / total) * 10) / 10 + 0.1;
    }
  });

  const part = `${opts.disk}.part`;
  await rm(part, { force: true });
  const fh = await open(part, 'w', 0o644);
  let written = 0;
  try {
    await fh.truncate(config.diskBytes);
    // Two in flight: inflating is the cost, and each holds a 64 MiB buffer.
    await pool(config.chunks, 2, async (c) => {
      const raw = await zstdDecompress(await readFile(blobFile(opts.stagingDir, c.digest)));
      if (raw.length !== c.length || sha256(raw) !== c.rawSha256) {
        await rm(blobFile(opts.stagingDir, c.digest), { force: true });
        throw new Error(
          `vz: the part at ${String(c.offset)} does not inflate to what was published`,
        );
      }
      const n = await writeSparse(fh, raw, c.offset);
      written += n;
    });
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => {});
    await rm(part, { force: true });
    throw err;
  }
  await fh.close();
  await rename(part, opts.disk);
  await rm(opts.stagingDir, { recursive: true, force: true });
  return { status: 'pulled', config, downloadedBytes: downloaded, writtenBytes: written };
}

function blobFile(dir: string, digest: string): string {
  return join(dir, digest.replace(/^sha256:/, ''));
}

async function fetchBlobToMemory(client: RegistryClient, d: OciDescriptor): Promise<Buffer> {
  const res = await client.getBlob(d.digest);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== d.size || `sha256:${sha256(buf)}` !== d.digest) {
    throw new Error(`vz: blob ${d.digest} failed its checksum`);
  }
  return buf;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/**
 * Download one blob into `dir/<hex>`, continuing a `.part` left by an earlier attempt with an
 * HTTP Range request and retrying a dropped connection from where it stopped. The file is renamed
 * into place only once its sha256 matches the digest. Returns the bytes fetched this time.
 */
export async function fetchBlobResumable(
  client: RegistryClient,
  digest: string,
  size: number,
  dir: string,
  attempts = 4,
): Promise<number> {
  const hex = digest.replace(/^sha256:/, '');
  const final = join(dir, hex);
  if (existsSync(final)) {
    if ((await stat(final)).size === size && (await sha256File(final)) === hex) return 0;
    await rm(final, { force: true });
  }
  const part = `${final}.part`;
  let fetched = 0;
  for (let attempt = 1; ; attempt++) {
    let have = existsSync(part) ? (await stat(part)).size : 0;
    if (have > size) {
      await rm(part, { force: true });
      have = 0;
    }
    try {
      if (have < size) {
        const res = await client.getBlob(digest, have);
        if (have > 0 && res.status !== 206) have = 0; // the server ignored Range
        if (!res.body) throw new Error(`vz: blob ${digest}: empty response`);
        // Each piece is on disk once its write resolves, so a dropped connection leaves a .part
        // the next attempt continues.
        const out = await open(part, have > 0 ? 'a' : 'w');
        try {
          for await (const piece of res.body as unknown as AsyncIterable<Uint8Array>) {
            await out.write(piece);
            fetched += piece.length;
          }
        } finally {
          await out.close();
        }
      }
      const got = (await stat(part)).size;
      if (got !== size || (await sha256File(part)) !== hex) {
        await rm(part, { force: true });
        throw new Error(`vz: blob ${digest} failed its checksum`);
      }
      await rename(part, final);
      return fetched;
    } catch (err) {
      const status = err instanceof RegistryError ? err.status : 0;
      // A refusal (no such blob, no access) will not change on a retry; a drop or a throttle may.
      const final = status >= 400 && status < 500 && status !== 408 && status !== 429;
      if (final || attempt >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

function mib(n: number): string {
  return `${String(Math.round(n / 1024 / 1024))} MiB`;
}

function gib(n: number): string {
  return `${String(Math.round(n / 1024 ** 3))} GiB`;
}
