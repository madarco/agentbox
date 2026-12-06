/**
 * Ubuntu 24.04's arm64 cloud image, downloaded once, checked against Ubuntu's SHA256SUMS, and
 * converted to a sparse raw disk under `~/.agentbox/vz/images/`. Every bake clones the raw.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { qcow2ToRaw } from './qcow2.js';
import { vzImagesDir } from './paths.js';

export const UBUNTU_IMAGE_BASE_URL = 'https://cloud-images.ubuntu.com/noble/current/';
export const UBUNTU_IMAGE_FILE = 'noble-server-cloudimg-arm64.img';

/** The sha256 SHA256SUMS lists for `file`, or null. Lines are `<sha> *<file>` or `<sha>  <file>`. */
export function shaFromSums(sums: string, file: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (m && m[2] === file) return m[1] ?? null;
  }
  return null;
}

export interface UbuntuRaw {
  /** The converted raw disk. */
  path: string;
  sha256: string;
  /** False when the raw was already cached. */
  fetched: boolean;
}

export interface EnsureUbuntuRawOptions {
  home?: string;
  log?: (line: string) => void;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/**
 * The raw disk for Ubuntu's current arm64 cloud image. Offline, with no checksum list to compare
 * against, the newest raw already converted is used.
 */
export async function ensureUbuntuRaw(opts: EnsureUbuntuRawOptions = {}): Promise<UbuntuRaw> {
  const log = opts.log ?? (() => {});
  const baseUrl = opts.baseUrl ?? UBUNTU_IMAGE_BASE_URL;
  const doFetch = opts.fetchImpl ?? fetch;
  const dir = vzImagesDir(opts.home);
  await mkdir(dir, { recursive: true });

  let sha: string | null = null;
  try {
    const res = await doFetch(new URL('SHA256SUMS', baseUrl));
    if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
    sha = shaFromSums(await res.text(), UBUNTU_IMAGE_FILE);
    if (!sha) throw new Error(`SHA256SUMS lists no ${UBUNTU_IMAGE_FILE}`);
  } catch (err) {
    const cached = await newestCachedRaw(dir);
    if (cached) {
      log(
        `could not read Ubuntu's SHA256SUMS (${(err as Error).message}); using the cached ${cached.path}`,
      );
      return { ...cached, fetched: false };
    }
    throw new Error(
      `vz: could not read ${new URL('SHA256SUMS', baseUrl).href}: ${(err as Error).message}`,
    );
  }

  const stem = `noble-arm64-${sha.slice(0, 16)}`;
  const raw = join(dir, `${stem}.raw`);
  if (existsSync(raw)) return { path: raw, sha256: sha, fetched: false };

  const img = join(dir, `${stem}.img`);
  if (!existsSync(img) || (await sha256File(img)) !== sha) {
    const part = `${img}.part`;
    const url = new URL(UBUNTU_IMAGE_FILE, baseUrl);
    log(`downloading ${url.href}`);
    const started = Date.now();
    const res = await doFetch(url);
    if (!res.ok || !res.body) throw new Error(`vz: GET ${url.href}: HTTP ${String(res.status)}`);
    const total = Number(res.headers.get('content-length') ?? 0);
    const hash = createHash('sha256');
    let got = 0;
    let nextReport = 0.1;
    const body = Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>);
    body.on('data', (chunk: Buffer) => {
      hash.update(chunk);
      got += chunk.length;
      if (total > 0 && got / total >= nextReport) {
        log(`downloaded ${String(Math.round((got / total) * 100))}% of ${mb(total)}`);
        nextReport += 0.1;
      }
    });
    try {
      await pipeline(body, createWriteStream(part, { mode: 0o644 }));
    } catch (err) {
      await rm(part, { force: true });
      throw err;
    }
    const digest = hash.digest('hex');
    if (digest !== sha) {
      await rm(part, { force: true });
      throw new Error(`vz: ${UBUNTU_IMAGE_FILE} checksum mismatch (got ${digest}, want ${sha})`);
    }
    await rename(part, img);
    log(
      `downloaded ${mb(got)} in ${String(Math.round((Date.now() - started) / 1000))} s, sha256 ok`,
    );
  }

  log(`converting ${img} to raw`);
  const started = Date.now();
  const tmp = `${raw}.part`;
  try {
    const r = await qcow2ToRaw(img, tmp);
    await rename(tmp, raw);
    log(
      `converted to ${mb(r.size)} raw (${mb(r.written)} of data) in ${String(Date.now() - started)} ms`,
    );
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  // The qcow2 is only an input: the raw is what bakes clone.
  await rm(img, { force: true });
  return { path: raw, sha256: sha, fetched: true };
}

async function newestCachedRaw(dir: string): Promise<{ path: string; sha256: string } | null> {
  let best: { path: string; sha256: string; mtime: number } | null = null;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const m = /^noble-arm64-([0-9a-f]{16})\.raw$/.exec(name);
    if (!m) continue;
    const path = join(dir, name);
    const st = await stat(path);
    if (!best || st.mtimeMs > best.mtime) best = { path, sha256: m[1] ?? '', mtime: st.mtimeMs };
  }
  return best ? { path: best.path, sha256: best.sha256 } : null;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

function mb(n: number): string {
  return `${String(Math.round(n / 1024 / 1024))} MB`;
}
