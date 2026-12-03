// A multi-repo project's own agentbox.yaml, kept on the hub (docs/plans/multi-repo-plan.md
// §4.4): a control box has no container folder to read one from. Writing it into
// a box at create time is the create worker's (Phase 6).
//
// The check here is deliberately shallow: the YAML parses, the top is a mapping,
// it fits the cap, and unknown top-level keys come back as warnings. The full
// parser is ctl's `parseConfig`, which lives in the in-box daemon package
// (@agentbox/ctl pulls the supervisor and the relay with it), so the box remains
// the real gate when the file is used. Nothing is executed or interpolated.
import { PROJECT_CONFIG_MAX_BYTES } from '@agentbox/hub-api';
import { AGENT_SYNC_SPECS } from '@agentbox/sandbox-core';
import { isMap, isScalar, parseDocument } from 'yaml';
import type { ProjectRepoInput } from './multi-repo-store';

/**
 * ctl's own top-level keys (`TOP_LEVEL_KEYS` in packages/ctl/src/config.ts),
 * plus `include` and `repos`, which the multi-repo phases add.
 */
const BASE_TOP_LEVEL_KEYS = [
  'services',
  'tasks',
  'ide',
  'defaults',
  'carry',
  'replacements',
  'tools',
  'include',
  'repos',
] as const;

/**
 * An agent's `agentbox.yaml` overlay key (`openclaw:`), the extra keys ctl's
 * daemon accepts (`extraTopLevelKeys`, from each agent's `configRender`).
 */
export function overlayKeys(): string[] {
  return AGENT_SYNC_SPECS.flatMap((s) => (s.configRender ? [s.configRender.overlayKey] : []));
}

export type ConfigCheck = { ok: true; warnings: string[] } | { ok: false; error: string };

/** Validate the raw text of an agentbox.yaml. Pure; `extraKeys` are agent overlay keys. */
export function checkProjectConfig(text: string, extraKeys: readonly string[] = []): ConfigCheck {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > PROJECT_CONFIG_MAX_BYTES) {
    return {
      ok: false,
      error: `agentbox.yaml is too large (${String(bytes)} bytes, max ${String(PROJECT_CONFIG_MAX_BYTES)})`,
    };
  }
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: true });
  const first = doc.errors[0];
  if (first) return { ok: false, error: `invalid YAML: ${first.message}` };
  if (doc.contents === null) return { ok: true, warnings: [] };
  if (!isMap(doc.contents)) {
    return {
      ok: false,
      error: 'agentbox.yaml must be a mapping at the top (services:, tasks:, ...)',
    };
  }
  // Resolving it bounds alias expansion: a billion-laughs file is refused, not expanded.
  try {
    doc.toJS({ maxAliasCount: 100 });
  } catch (e) {
    return { ok: false, error: `invalid YAML: ${e instanceof Error ? e.message : String(e)}` };
  }
  const known = new Set<string>([...BASE_TOP_LEVEL_KEYS, ...extraKeys]);
  const warnings: string[] = [];
  for (const pair of doc.contents.items) {
    const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
    if (!known.has(key)) {
      warnings.push(`unknown top-level key "${key}" (typo, or written by a newer agentbox)`);
    }
  }
  return { ok: true, warnings };
}

/**
 * The `repos:` list of a stored file, as repo inputs: `undefined` when the file
 * has none, an error when it is there but not a list of `{ url, path?, primary? }`.
 * Only shape is checked here; the URLs go through the same rules as the API's.
 */
export function reposOfConfig(
  text: string,
): { ok: true; repos: ProjectRepoInput[] | undefined } | { ok: false; error: string } {
  let doc: unknown;
  try {
    doc = parseDocument(text).toJS({ maxAliasCount: 100 });
  } catch {
    return { ok: true, repos: undefined };
  }
  if (!doc || typeof doc !== 'object' || !('repos' in doc)) return { ok: true, repos: undefined };
  const raw = (doc as { repos: unknown }).repos;
  const bad = { ok: false as const, error: 'repos: must be a list of { url, path?, primary? }' };
  if (!Array.isArray(raw)) return bad;
  const out: ProjectRepoInput[] = [];
  for (const r of raw as unknown[]) {
    if (!r || typeof r !== 'object') return bad;
    const { url, path, primary } = r as Record<string, unknown>;
    if (typeof url !== 'string') return bad;
    if (path !== undefined && typeof path !== 'string') return bad;
    if (primary !== undefined && typeof primary !== 'boolean') return bad;
    out.push({ url, ...(path !== undefined ? { path } : {}), ...(primary ? { primary } : {}) });
  }
  return { ok: true, repos: out };
}
