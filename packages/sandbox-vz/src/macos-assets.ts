/**
 * The files the vz-macos bake copies into the builder guest, and the fingerprint they make.
 *
 * The darwin scripts ship under `runtime/vz/macos/` in the CLI package
 * (apps/cli/scripts/stage-runtime.mjs) and live in `packages/sandbox-vz/scripts/macos/` in the
 * repo; the ctl bundle is the one every Linux bake installs.
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeContextManifest,
  resolveStagedRuntimeRoot,
  type ContextManifest,
} from '@agentbox/sandbox-core';
import { findStagedCliRuntimeRoot, resolveRuntimeAssets } from '@agentbox/sandbox-hetzner';

const SELF = dirname(fileURLToPath(import.meta.url));

/** The scripts dir's files; `name` is also the basename in the guest's staging dir. */
const MACOS_SCRIPTS = [
  { name: 'install-macos.sh', mode: 0o755 },
  { name: 'agentbox-vnc-start', mode: 0o755 },
  { name: 'agentbox-seed', mode: 0o755 },
  { name: 'sh.agent-box.seed.plist', mode: 0o644 },
] as const;

export interface MacosAsset {
  /** Basename in `/tmp/agentbox-macos/` in the guest, and the fingerprint key. */
  name: string;
  localPath: string;
  mode: number;
}

/** The darwin scripts dir: the staged `runtime/vz/macos/`, else the repo's. */
export function resolveMacosScriptsDir(): string {
  const staged = resolveStagedRuntimeRoot(SELF, 'vz/macos/install-macos.sh');
  if (staged) return join(staged, 'vz', 'macos');
  const tried: string[] = [];
  let cur = SELF;
  for (let i = 0; i < 8; i++) {
    const candidate = resolve(cur, 'packages', 'sandbox-vz', 'scripts', 'macos');
    tried.push(candidate);
    if (existsSync(join(candidate, 'install-macos.sh'))) return candidate;
    const local = resolve(cur, 'scripts', 'macos');
    tried.push(local);
    if (existsSync(join(local, 'install-macos.sh'))) return local;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  throw new Error(
    `vz-macos: cannot find the darwin bake scripts (runtime/vz/macos in the CLI package, or packages/sandbox-vz/scripts/macos in the repo); tried:\n  ${tried.join('\n  ')}`,
  );
}

export function resolveMacosAssets(opts: { cliRuntimeRoot?: string } = {}): MacosAsset[] {
  const dir = resolveMacosScriptsDir();
  const out: MacosAsset[] = MACOS_SCRIPTS.map((s) => ({
    name: s.name,
    localPath: join(dir, s.name),
    mode: s.mode,
  }));
  const ctl = resolveRuntimeAssets({
    cliRuntimeRoot: opts.cliRuntimeRoot ?? findStagedCliRuntimeRoot(),
  }).find((a) => a.name === 'agentbox-ctl');
  if (!ctl) throw new Error('vz-macos: the agentbox-ctl bundle is missing from the runtime assets');
  out.push({ name: 'agentbox-ctl', localPath: ctl.localPath, mode: 0o755 });
  return out;
}

export async function macosContextManifest(assets?: MacosAsset[]): Promise<ContextManifest> {
  const list = assets ?? resolveMacosAssets();
  return computeContextManifest(list.map((a) => ({ rel: `macos/${a.name}`, abs: a.localPath })));
}
