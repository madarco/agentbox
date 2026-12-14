/**
 * Build the agentbox-vz helper from source at prepare time (plan D2): `swiftc -O` once, then one
 * minimal app bundle per guest kind (`HELPER_FLAVORS`), each with the same binary, its own bundle
 * id and an icon the binary draws (`render-icon`: a screen in the guest's color with the AgentBox
 * logo), so a box window shows as "AgentBox Screen" with its kind's icon in the Dock. Each bundle
 * is ad hoc signed with the virtualization entitlement. Cached at
 * `~/.agentbox/vz/bin/agentbox-vz-<sourcehash>/<flavor>.app`. Nothing native ships prebuilt; the
 * npm package carries the sources under `runtime/vz/vz-helper/` (apps/cli/scripts/stage-runtime.mjs).
 *
 * Old builds are kept: a running box keeps the helper version it was started with.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { resolveStagedRuntimeRoot } from '@agentbox/sandbox-core';
import {
  HELPER_FLAVORS,
  helperBinaryPath,
  helperBuildDir,
  type HelperFlavor,
  vzBinDir,
  vzHome,
} from './paths.js';

const SELF = dirname(fileURLToPath(import.meta.url));

/** Written into the build dir only, so the binary can report the hash it was built from. */
export const GENERATED_BUILD_INFO = 'BuildInfo.generated.swift';
export const ENTITLEMENTS_FILE = 'vz.entitlements';
export const INFO_PLIST_FILE = 'Info.plist';
/** Files besides the `.swift` sources that the hash covers and the build needs. */
const BUNDLE_FILES = [ENTITLEMENTS_FILE, INFO_PLIST_FILE];
/** Info.plist's `CFBundleIdentifier`; each bundle appends its flavor. */
const BUNDLE_ID = 'sh.agent-box.vz-helper';
/** Point sizes of a macOS app icon; each comes at 1x and 2x. */
const ICON_SIZES = [16, 32, 128, 256, 512];

/** Deployment target: save/restore and NVMe need macOS 14. */
const SWIFT_TARGET = 'arm64-apple-macos14.0';

/**
 * The helper's Swift sources: the CLI's staged `runtime/vz/vz-helper/` first, then the monorepo's
 * `native/vz-helper/` in dev.
 */
export function resolveHelperSourceDir(): string {
  const staged = resolveStagedRuntimeRoot(SELF, 'vz/vz-helper/main.swift');
  if (staged) return join(staged, 'vz', 'vz-helper');
  const tried: string[] = [];
  let cur = SELF;
  for (let i = 0; i < 8; i++) {
    const candidate = resolve(cur, 'native', 'vz-helper');
    tried.push(candidate);
    if (existsSync(join(candidate, 'main.swift'))) return candidate;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  throw new Error(
    `vz: cannot find the agentbox-vz Swift sources (runtime/vz/vz-helper in the CLI package, or native/vz-helper in the repo); tried:\n  ${tried.join('\n  ')}`,
  );
}

/**
 * The files that make up the helper: every `.swift` plus the entitlements and the bundles'
 * Info.plist, sorted by name. The icons are drawn by the Swift code, so the hash covers them.
 */
export function helperSourceFiles(sourceDir: string): string[] {
  const names = readdirSync(sourceDir)
    .filter((n) => (n.endsWith('.swift') && n !== GENERATED_BUILD_INFO) || BUNDLE_FILES.includes(n))
    .sort();
  const missing = ['main.swift', ...BUNDLE_FILES].filter((n) => !names.includes(n));
  if (missing.length > 0) {
    throw new Error(`vz: ${sourceDir} is missing ${missing.join(', ')}`);
  }
  return names;
}

/**
 * sha256 over (name, bytes) of each source file, first 16 hex chars. Names are part of the hash
 * so the staged copy and the monorepo copy agree only when they hold the same files.
 */
export function helperSourceHash(sourceDir: string): string {
  const h = createHash('sha256');
  for (const name of helperSourceFiles(sourceDir)) {
    h.update(name);
    h.update('\0');
    h.update(readFileSync(join(sourceDir, name)));
    h.update('\0');
  }
  return h.digest('hex').slice(0, 16);
}

export interface EnsureHelperOptions {
  /** Which guest kind's bundle to return (its Dock icon). Default `vz`. */
  flavor?: HelperFlavor;
  home?: string;
  sourceDir?: string;
  log?: (line: string) => void;
  /** Rebuild even when a binary for this hash exists. */
  force?: boolean;
}

export interface HelperBinary {
  path: string;
  hash: string;
  /** False on a cache hit. */
  built: boolean;
  ms: number;
}

/**
 * Return the helper binary for the current sources, building every flavor's bundle on a miss. A
 * cached build counts only if each bundle's binary is there and the requested one runs and
 * reports the expected hash, so a half-written build is rebuilt.
 */
export async function ensureHelperBinary(opts: EnsureHelperOptions = {}): Promise<HelperBinary> {
  const started = Date.now();
  const log = opts.log ?? (() => {});
  if (platform() !== 'darwin' || arch() !== 'arm64') {
    throw new Error(
      `vz: the agentbox-vz helper needs macOS on Apple silicon (this is ${platform()}-${arch()})`,
    );
  }
  const sourceDir = opts.sourceDir ?? resolveHelperSourceDir();
  const hash = helperSourceHash(sourceDir);
  const flavor = opts.flavor ?? 'vz';
  const finalPath = helperBinaryPath(hash, flavor, opts.home);
  const finalDir = helperBuildDir(hash, opts.home);

  if (!opts.force && (await builtFor(hash, flavor, opts.home))) {
    return { path: finalPath, hash, built: false, ms: Date.now() - started };
  }

  log(`building agentbox-vz ${hash} from ${sourceDir}`);
  await mkdir(vzBinDir(opts.home), { recursive: true });
  const buildRoot = join(vzHome(opts.home), 'build');
  await mkdir(buildRoot, { recursive: true });
  const work = await mkdtemp(join(buildRoot, `${hash}-`));
  try {
    const names = helperSourceFiles(sourceDir);
    for (const n of names) await copyFile(join(sourceDir, n), join(work, n));
    await writeFile(join(work, GENERATED_BUILD_INFO), `let helperSourceHash = "${hash}"\n`);
    const swiftFiles = [...names.filter((n) => n.endsWith('.swift')), GENERATED_BUILD_INFO];
    const binary = join(work, 'agentbox-vz');
    await runTool(
      'swiftc',
      ['-O', '-swift-version', '5', '-target', SWIFT_TARGET, '-o', binary, ...swiftFiles],
      work,
    );
    if (!(await reportsHash(binary, hash))) {
      throw new Error(`vz: the freshly built helper does not report hash ${hash}`);
    }

    const out = join(work, 'out');
    for (const f of HELPER_FLAVORS) await makeBundle(work, binary, join(out, `${f}.app`), f);

    if (opts.force) await rm(finalDir, { recursive: true, force: true });
    try {
      // rename is atomic on the same volume. A directory cannot replace a non-empty one, so a
      // concurrent build of the same hash that landed first wins and this copy is dropped.
      await rename(out, finalDir);
    } catch (err) {
      if (!(await builtFor(hash, flavor, opts.home))) throw err;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  const ms = Date.now() - started;
  log(`built ${finalDir} in ${String(ms)} ms`);
  return { path: finalPath, hash, built: true, ms };
}

/**
 * One flavor's bundle: the binary, Info.plist with the flavor's bundle id, and the icon rendered
 * by the binary itself. Signing the bundle seals Info.plist and the icon with the binary; the
 * entitlement lands on the main executable.
 */
async function makeBundle(
  work: string,
  binary: string,
  bundle: string,
  flavor: HelperFlavor,
): Promise<void> {
  const contents = join(bundle, 'Contents');
  const exe = join(contents, 'MacOS', 'agentbox-vz');
  const resources = join(contents, 'Resources');
  await mkdir(dirname(exe), { recursive: true });
  await mkdir(resources, { recursive: true });
  await copyFile(binary, exe);
  await chmod(exe, 0o755);
  const plist = join(contents, INFO_PLIST_FILE);
  await copyFile(join(work, INFO_PLIST_FILE), plist);
  await runTool(
    'plutil',
    ['-replace', 'CFBundleIdentifier', '-string', `${BUNDLE_ID}.${flavor}`, plist],
    work,
  );

  const iconset = join(work, `${flavor}.iconset`);
  await mkdir(iconset, { recursive: true });
  const master = join(work, `${flavor}-1024.png`);
  await runTool(binary, ['render-icon', flavor, master], work);
  for (const size of ICON_SIZES) {
    for (const scale of [1, 2]) {
      const px = size * scale;
      const name = `icon_${String(size)}x${String(size)}${scale === 2 ? '@2x' : ''}.png`;
      await runTool(
        'sips',
        ['-z', String(px), String(px), master, '--out', join(iconset, name)],
        work,
      );
    }
  }
  await runTool('iconutil', ['-c', 'icns', iconset, '-o', join(resources, 'AppIcon.icns')], work);

  await runTool('codesign', ['-s', '-', '-f', '--entitlements', ENTITLEMENTS_FILE, bundle], work);
}

/** Every flavor's bundle is in place and the one asked for runs and reports the hash. */
async function builtFor(hash: string, flavor: HelperFlavor, home?: string): Promise<boolean> {
  if (!HELPER_FLAVORS.every((f) => existsSync(helperBinaryPath(hash, f, home)))) return false;
  return reportsHash(helperBinaryPath(hash, flavor, home), hash);
}

async function reportsHash(binary: string, hash: string): Promise<boolean> {
  if (!existsSync(binary)) return false;
  try {
    const r = await execa(binary, ['version'], { timeout: 10_000, reject: false });
    return r.exitCode === 0 && r.stdout.trim() === hash;
  } catch {
    return false;
  }
}

async function runTool(cmd: string, args: string[], cwd: string): Promise<void> {
  let r;
  try {
    r = await execa(cmd, args, { cwd, reject: false, all: true });
  } catch (err) {
    throw new Error(`vz: could not run ${cmd}: ${(err as Error).message}`);
  }
  if (r.failed || r.exitCode !== 0) {
    const missing = (r as { code?: string }).code === 'ENOENT';
    const hint =
      missing || /xcrun: error|active developer path/.test(r.all ?? '')
        ? ' Install the Command Line Tools with `xcode-select --install`.'
        : '';
    throw new Error(
      `vz: ${cmd} failed (exit ${String(r.exitCode)}).${hint}\n${(r.all ?? '').trim().slice(-4000)}`,
    );
  }
}
