/**
 * OpenCode's config copied into a box carries no MCP servers
 * (docs/mcp-servers-plan.md, Phase 1): the box's come from the hub library
 * through ctl's `servers` entry in the box-local `~/.config/opencode/opencode.json`,
 * each key only in that server's process. A copied `mcp` table would hand every
 * box every key in the user's config.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripJsonComments } from '@agentbox/core';

/** The config file names OpenCode reads from its config dir. */
export const OPENCODE_CONFIG_NAMES = ['opencode.json', 'opencode.jsonc', 'config.json'] as const;

/**
 * `text` without its top-level `mcp` table. Comments are lost when it changes
 * (the box copy is derived); an unparseable file is left as is.
 */
export function stripOpencodeMcp(text: string): {
  text: string;
  removed: string[];
  /** It does not parse: nothing in it can be checked, so it must not ship. */
  unparseable?: true;
} {
  let cfg: unknown;
  try {
    cfg = JSON.parse(stripJsonComments(text));
  } catch {
    return { text, removed: [], unparseable: true };
  }
  if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg) || !('mcp' in cfg)) {
    return { text, removed: [] };
  }
  const root = cfg as Record<string, unknown>;
  const mcp = root.mcp;
  const removed =
    mcp !== null && typeof mcp === 'object' && !Array.isArray(mcp) ? Object.keys(mcp) : [];
  delete root.mcp;
  return { text: `${JSON.stringify(root, null, 2)}\n`, removed };
}

/** What a config file that does not parse is replaced with in a box. */
export const UNPARSEABLE_REPLACEMENT = '{}\n';

export function unparseableWarning(name: string): string {
  return `opencode: ~/.config/opencode/${name} does not parse, so it was not copied into the box (its MCP servers and keys could not be checked)`;
}

/**
 * Rewrite the config files under `configDir` in place (a stage dir, never the
 * host's). A file that does not parse is removed from the stage: it fails
 * closed, with a warning.
 */
export async function stripOpencodeMcpInDir(
  configDir: string,
): Promise<{ removed: string[]; warnings: string[] }> {
  const removed: string[] = [];
  const warnings: string[] = [];
  for (const name of OPENCODE_CONFIG_NAMES) {
    const path = join(configDir, name);
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null) continue;
    const r = stripOpencodeMcp(text);
    if (r.unparseable) {
      await rm(path, { force: true });
      warnings.push(unparseableWarning(name));
      continue;
    }
    if (r.text === text) continue;
    await writeFile(path, r.text);
    removed.push(...r.removed);
  }
  return { removed, warnings };
}

/**
 * Docker: copies of the host's config files without `mcp`, laid over the
 * rsynced config dir after the loopback overlay. `base(rel)` returns the
 * overlay's rewritten copy of a file when it made one, so both rewrites apply.
 */
export async function stageOpencodeMcpOverlay(
  files: readonly { src: string; rel: string }[],
  base: (rel: string) => Promise<string | null>,
): Promise<{ dir: string | null; warnings: string[]; cleanup: () => Promise<void> }> {
  let dir: string | null = null;
  const warnings: string[] = [];
  for (const f of files) {
    const text = (await base(f.rel)) ?? (await readFile(f.src, 'utf8').catch(() => null));
    if (text === null) continue;
    const r = stripOpencodeMcp(text);
    if (r.text === text && !r.unparseable) continue;
    if (r.unparseable) warnings.push(unparseableWarning(f.rel.split('/').pop() ?? f.rel));
    dir ??= await mkdtemp(join(tmpdir(), 'agentbox-opencode-mcp-'));
    const dest = join(dir, f.rel);
    await mkdir(dirname(dest), { recursive: true });
    // An unparseable file is replaced with an empty config: the rsync already
    // copied the raw one, and this overlay is laid over it.
    await writeFile(dest, r.unparseable ? UNPARSEABLE_REPLACEMENT : r.text);
  }
  const made = dir;
  return {
    dir: made,
    warnings,
    cleanup: async () => {
      if (made) await rm(made, { recursive: true, force: true });
    },
  };
}
