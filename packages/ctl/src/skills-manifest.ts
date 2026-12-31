/**
 * Applies the `manifest` skills injection (`AgentSkillsSpec.inject`) in the box:
 * the library dir named in each agent's config file. The entry is the same in
 * every box, so a file on a shared docker volume holds one correct entry for all
 * of them, and each box's agent reads its own box-local library through it.
 * Never throws: a file it cannot parse is reported and left alone.
 */
import { readFile } from 'node:fs/promises';
import { applySkillsManifest, BOX_HOME, filledManifestEntry } from '@agentbox/core';
import { expandHome, resolveTarget, writeAgentConfigFile } from './mcp-register.js';

export interface SkillsManifestTarget {
  agent: string;
  /** Absolute or `~/`-relative. */
  file: string;
  arrayPath: readonly string[];
  /** The entry as declared: `{dir}` stands for the library dir. */
  entry: Readonly<Record<string, string>>;
}

/** Add each target's entry to its file, one write at a time (two agents may share a file). */
export async function registerSkillsManifests(
  targets: readonly SkillsManifestTarget[],
  opts: { home?: string; log?: (line: string) => void } = {},
): Promise<void> {
  for (const t of targets) {
    const file = expandHome(t.file, opts.home ?? BOX_HOME);
    try {
      const path = await resolveTarget(file);
      const current = await readFile(path, 'utf8').catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      const r = applySkillsManifest(current, t.arrayPath, filledManifestEntry(t.entry));
      if (!r.ok) {
        opts.log?.(`skills: could not add the library to ${file} for ${t.agent}: ${r.reason}`);
        continue;
      }
      if (!r.changed) continue;
      await writeAgentConfigFile(path, r.text);
      opts.log?.(`skills: added the library to ${file} for ${t.agent}`);
    } catch (err) {
      opts.log?.(
        `skills: could not add the library to ${file} for ${t.agent}: ${(err as Error).message}`,
      );
    }
  }
}
