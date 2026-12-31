/**
 * The `manifest` skills injection (`AgentSkillsSpec.inject`) as a pure text
 * transform: one entry naming the box's library dir, added to a JSON array in
 * an agent's own config file (antigravity: `~/.gemini/config/skills.json`
 * `entries`). ctl applies it in every box; an agent's stager may apply it too,
 * so a host sync onto a shared volume does not drop it.
 */
import { BOX_SKILLS_LIBRARY_DIR } from './agent-spec.js';

export type SkillsManifestResult =
  | { ok: true; changed: boolean; text: string }
  | { ok: false; reason: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** The declared entry with `{dir}` filled in. */
export function filledManifestEntry(
  entry: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(entry).map(([k, v]) => [k, v.split('{dir}').join(BOX_SKILLS_LIBRARY_DIR)]),
  );
}

/**
 * `text` (the file's content, `null` when missing) with `entry` in the array at
 * `arrayPath`, added once: an entry with the same fields is left as is, and
 * nothing else in the file changes.
 */
export function applySkillsManifest(
  text: string | null,
  arrayPath: readonly string[],
  entry: Readonly<Record<string, string>>,
): SkillsManifestResult {
  if (arrayPath.length === 0) return { ok: false, reason: 'empty arrayPath' };
  let root: unknown = {};
  if (text !== null && text.trim() !== '') {
    try {
      root = JSON.parse(text);
    } catch (err) {
      return { ok: false, reason: `not valid JSON: ${(err as Error).message}` };
    }
  }
  if (!isRecord(root)) return { ok: false, reason: 'the top level is not an object' };
  let node: Record<string, unknown> = root;
  for (const key of arrayPath.slice(0, -1)) {
    const next = node[key];
    if (next === undefined) {
      const created: Record<string, unknown> = {};
      node[key] = created;
      node = created;
    } else if (isRecord(next)) {
      node = next;
    } else {
      return { ok: false, reason: `${arrayPath.join('.')} is not under an object` };
    }
  }
  const last = arrayPath[arrayPath.length - 1]!;
  const list = node[last] ?? [];
  if (!Array.isArray(list)) return { ok: false, reason: `${arrayPath.join('.')} is not an array` };
  const want = JSON.stringify(entry);
  if (list.some((e) => JSON.stringify(e) === want)) {
    return { ok: true, changed: false, text: text ?? '' };
  }
  node[last] = [...list, { ...entry }];
  return { ok: true, changed: true, text: `${JSON.stringify(root, null, 2)}\n` };
}

