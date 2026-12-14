/**
 * The pinned Omarchy aarch64 ISO a `vz-omarchy` bake installs from (plan §7). The ISO carries
 * the whole root image, so a bake is repeatable until the pin moves; a new pin reruns the Phase
 * 7 checks (cidata format, mandatory LUKS, the `encrypt` hook).
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { vzImagesDir } from '../paths.js';

export interface OmarchyIsoPin {
  version: string;
  url: string;
  sha256: string;
  bytes: number;
}

export const OMARCHY_ISO: OmarchyIsoPin = {
  version: '4.6.0',
  url: 'https://iso.omarchy.org/omarchy-4.6.0-aarch64.iso',
  sha256: 'c0a0414dc6f56cd7c2e05f7fac3eab8d60cfdb3282f2e184374417527e999272',
  bytes: 6_055_989_248,
};

export function omarchyIsoFile(pin: OmarchyIsoPin = OMARCHY_ISO): string {
  return `omarchy-${pin.version}-aarch64.iso`;
}

export interface EnsureOmarchyIsoOptions {
  home?: string;
  pin?: OmarchyIsoPin;
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
}

export interface OmarchyIso {
  path: string;
  sha256: string;
  /** False when the verified ISO was already cached. */
  fetched: boolean;
}

/**
 * The verified ISO under `~/.agentbox/vz/images/`. Hashing 6 GB takes a few seconds, so a
 * `<iso>.verified` stamp (size + mtime + sha) lets later bakes skip it until the file changes.
 */
export async function ensureOmarchyIso(opts: EnsureOmarchyIsoOptions = {}): Promise<OmarchyIso> {
  const pin = opts.pin ?? OMARCHY_ISO;
  const log = opts.log ?? (() => {});
  const doFetch = opts.fetchImpl ?? fetch;
  const dir = vzImagesDir(opts.home);
  await mkdir(dir, { recursive: true });
  const iso = join(dir, omarchyIsoFile(pin));
  const stampPath = `${iso}.verified`;

  if (existsSync(iso)) {
    const st = await stat(iso);
    const stamp = `${String(st.size)} ${String(Math.floor(st.mtimeMs))} ${pin.sha256}\n`;
    if ((await readFile(stampPath, 'utf8').catch(() => '')) === stamp) {
      return { path: iso, sha256: pin.sha256, fetched: false };
    }
    log(`checking ${iso} against the pinned sha256`);
    const digest = await sha256File(iso);
    if (digest === pin.sha256) {
      await writeFile(stampPath, stamp);
      return { path: iso, sha256: pin.sha256, fetched: false };
    }
    log(`cached ISO does not match the pin (got ${digest.slice(0, 12)}); downloading again`);
    await rm(iso, { force: true });
    await rm(stampPath, { force: true });
  }

  const part = `${iso}.part`;
  log(`downloading ${pin.url} (${mb(pin.bytes)})`);
  const started = Date.now();
  const res = await doFetch(pin.url);
  if (!res.ok || !res.body)
    throw new Error(`vz-omarchy: GET ${pin.url}: HTTP ${String(res.status)}`);
  const total = Number(res.headers.get('content-length') ?? pin.bytes);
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
  if (digest !== pin.sha256) {
    await rm(part, { force: true });
    throw new Error(
      `vz-omarchy: ${omarchyIsoFile(pin)} checksum mismatch (got ${digest}, want ${pin.sha256})`,
    );
  }
  await rename(part, iso);
  const st = await stat(iso);
  await writeFile(
    stampPath,
    `${String(st.size)} ${String(Math.floor(st.mtimeMs))} ${pin.sha256}\n`,
  );
  log(`downloaded ${mb(got)} in ${String(Math.round((Date.now() - started) / 1000))} s, sha256 ok`);
  return { path: iso, sha256: pin.sha256, fetched: true };
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

function mb(n: number): string {
  return `${String(Math.round(n / 1024 / 1024))} MB`;
}
