/**
 * What agy's copied config becomes in a box (docs/mcp-servers-plan.md, Phase 1;
 * docs/hub-skills-plan.md). Runs on the stage dir only, never on a host file.
 *
 * - `config/mcp_config.json` carries no host MCP server: the box's come from the
 *   hub library through ctl's `servers` entry, each key only in that server's
 *   process. A copied `mcpServers` table would hand every box every key the user
 *   has. The file is always staged, with the AgentBox entries ctl writes, so a
 *   sync onto the shared docker volume both replaces a copy an older sync left
 *   there and keeps the entries every other box on it relies on.
 * - `config/skills.json`, when the user has one, gets the library entry ctl adds,
 *   for the same reason: the sync replaces the volume's copy.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AGENTBOX_MCP_ENTRIES,
  applyMcpRegistration,
  applySkillsManifest,
  filledManifestEntry,
} from '@agentbox/core';
import { resolveAgentSpec } from '@agentbox/sandbox-core';

const SPEC = resolveAgentSpec('antigravity');

/** `~/.gemini/config/<name>` of a `~/`-relative path, or null when it is elsewhere. */
function configRel(file: string): string | null {
  const prefix = '~/.gemini/config/';
  return file.startsWith(prefix) ? file.slice(prefix.length) : null;
}

/**
 * `text` without its `mcpServers` and with the AgentBox entries. A file that
 * does not parse becomes one holding only those entries.
 */
export function antigravityBoxMcpConfig(text: string | null): {
  text: string;
  removed: string[];
  unparseable?: true;
} {
  const mcp = SPEC.mcp;
  if (!mcp) throw new Error('antigravity: the registry row has no mcp target');
  let root: Record<string, unknown> = {};
  let unparseable = false;
  if (text !== null && text.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>;
      } else {
        unparseable = true;
      }
    } catch {
      unparseable = true;
    }
  }
  const servers = root.mcpServers;
  const removed =
    servers !== null && typeof servers === 'object' && !Array.isArray(servers)
      ? Object.keys(servers)
      : [];
  delete root.mcpServers;
  let out = `${JSON.stringify(root, null, 2)}\n`;
  for (const entry of AGENTBOX_MCP_ENTRIES) {
    const r = applyMcpRegistration(out, mcp, entry);
    if (r.ok) out = r.text;
  }
  return { text: out, removed, ...(unparseable ? { unparseable: true as const } : {}) };
}

/** Rewrite the staged `config/` files (see the module comment). Returns warnings. */
export async function prepareAntigravityBoxConfig(stageDir: string): Promise<string[]> {
  const warnings: string[] = [];
  const configDir = join(stageDir, 'config');
  const mcpRel = SPEC.mcp ? configRel(SPEC.mcp.file) : null;
  if (mcpRel) {
    const path = join(configDir, mcpRel);
    const current = await readFile(path, 'utf8').catch(() => null);
    const r = antigravityBoxMcpConfig(current);
    if (r.unparseable) {
      warnings.push(
        `antigravity: ~/.gemini/config/${mcpRel} does not parse, so it was not copied into the box (its MCP servers and keys could not be checked)`,
      );
    }
    await mkdir(configDir, { recursive: true });
    await writeFile(path, r.text, { mode: 0o600 });
  }
  const inject = SPEC.skills?.inject;
  const skillsRel = inject?.kind === 'manifest' ? configRel(inject.file) : null;
  if (inject?.kind === 'manifest' && skillsRel) {
    const path = join(configDir, skillsRel);
    const current = await readFile(path, 'utf8').catch(() => null);
    if (current !== null) {
      const r = applySkillsManifest(current, inject.arrayPath, filledManifestEntry(inject.entry));
      if (r.ok && r.changed) await writeFile(path, r.text);
    }
  }
  return warnings;
}
