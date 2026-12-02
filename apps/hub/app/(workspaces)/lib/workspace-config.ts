// A workspace's own agentbox.yaml, kept on the hub (docs/plans/multi-repo-plan.md
// §4.4): a control box has no container folder to read one from. This slice
// stores and serves it; writing it into a box at create time is the create
// worker's, later.
//
// The check here is deliberately shallow: the YAML parses, the top is a mapping,
// it fits the cap, and unknown top-level keys come back as warnings. The full
// parser is ctl's `parseConfig`, which lives in the in-box daemon package
// (@agentbox/ctl pulls the supervisor and the relay with it), so the box remains
// the real gate when the file is used. Nothing is executed or interpolated.
import { WORKSPACE_CONFIG_MAX_BYTES } from '@agentbox/hub-api';
import { readWorkspace, setWorkspaceConfig } from '@agentbox/relay';
import { AGENT_SYNC_SPECS } from '@agentbox/sandbox-core';
import { isMap, isScalar, parseDocument } from 'yaml';
import type { BackendDeps } from '../../../lib/backend-deps';
import type { WorkspaceConfigBackend, WorkspaceConfigResult } from './backend-types';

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
function overlayKeys(): string[] {
  return AGENT_SYNC_SPECS.flatMap((s) => (s.configRender ? [s.configRender.overlayKey] : []));
}

export type ConfigCheck = { ok: true; warnings: string[] } | { ok: false; error: string };

/** Validate the raw text of an agentbox.yaml. Pure; `extraKeys` are agent overlay keys. */
export function checkWorkspaceConfig(text: string, extraKeys: readonly string[] = []): ConfigCheck {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > WORKSPACE_CONFIG_MAX_BYTES) {
    return {
      ok: false,
      error: `agentbox.yaml is too large (${String(bytes)} bytes, max ${String(WORKSPACE_CONFIG_MAX_BYTES)})`,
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

export function createWorkspaceConfigBackend(deps: BackendDeps): WorkspaceConfigBackend {
  return {
    async getWorkspaceConfig(id: string) {
      const rec = await readWorkspace(id);
      if (!rec) return null;
      return {
        config: rec.config ?? null,
        ...(rec.configUpdatedAt ? { updatedAt: rec.configUpdatedAt } : {}),
      };
    },

    async setWorkspaceConfig(id: string, text: string): Promise<WorkspaceConfigResult> {
      // Blank clears: an editor emptied down to whitespace means "no file".
      const clear = text.trim() === '';
      const check = clear
        ? { ok: true as const, warnings: [] }
        : checkWorkspaceConfig(text, overlayKeys());
      if (!check.ok) return { ok: false, code: 'invalid_request', error: check.error };
      const rec = await setWorkspaceConfig(id, clear ? '' : text);
      if (!rec) return { ok: false, code: 'not_found', error: `unknown workspace ${id}` };
      deps.notify();
      return {
        ok: true,
        config: rec.config ?? null,
        ...(rec.configUpdatedAt ? { updatedAt: rec.configUpdatedAt } : {}),
        warnings: check.warnings,
      };
    },
  };
}
