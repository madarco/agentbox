/**
 * The tool policy of a proxied MCP server (docs/mcp-servers-plan.md, "Tool
 * policy and approvals"), applied host-side only. Pure.
 *
 * - `deny` refuses.
 * - `allow`, when set, refuses anything it and `confirm` do not name; a tool it
 *   names (and `confirm` does not) is allowed whatever its annotations say. The
 *   web's Allow / Ask / Deny control writes every listed tool into one of the
 *   three lists, so a tool the server adds later is refused until reviewed.
 * - `confirm` asks.
 * - Otherwise the annotations decide: `readOnlyHint: true` (and not
 *   `destructiveHint: true`) is allowed, anything else asks. The default
 *   policy trusts the server's own `readOnlyHint`: an admin who does not, lists
 *   the tool in `confirm`.
 */
import type { McpToolPolicy } from '../server-def.js';

export type McpToolDecision = 'allow' | 'ask' | 'deny';

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  title?: string;
}

export interface McpToolPolicyResult {
  decision: McpToolDecision;
  /** Which rule decided, for the tools route and the audit. */
  why: 'deny' | 'not-allowed' | 'confirm' | 'allow' | 'read-only' | 'destructive' | 'no-hints';
  /** `readOnlyHint: true` (information; a `confirm` ask is never auto-answered as safe). */
  readOnly: boolean;
  /**
   * An ask `box.autoApproveSafeHostActions` may answer. Never a `confirm` ask:
   * the admin asked for a person there.
   */
  safe: boolean;
}

const globCache = new Map<string, RegExp>();

function globRe(glob: string): RegExp {
  let re = globCache.get(glob);
  if (!re) {
    const body = glob
      .split('')
      .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[\\^$.|+()[\]{}]/g, '\\$&')))
      .join('');
    re = new RegExp(`^${body}$`);
    if (globCache.size > 1000) globCache.clear();
    globCache.set(glob, re);
  }
  return re;
}

/** True when `name` matches one of the `*` / `?` globs. */
export function matchesToolGlob(globs: readonly string[] | undefined, name: string): boolean {
  return (globs ?? []).some((g) => globRe(g).test(name));
}

function annotationsOf(raw: unknown): McpToolAnnotations {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const a = raw as Record<string, unknown>;
  const out: McpToolAnnotations = {};
  if (typeof a.readOnlyHint === 'boolean') out.readOnlyHint = a.readOnlyHint;
  if (typeof a.destructiveHint === 'boolean') out.destructiveHint = a.destructiveHint;
  if (typeof a.idempotentHint === 'boolean') out.idempotentHint = a.idempotentHint;
  if (typeof a.openWorldHint === 'boolean') out.openWorldHint = a.openWorldHint;
  if (typeof a.title === 'string') out.title = a.title;
  return out;
}

export function resolveToolPolicy(
  policy: McpToolPolicy | undefined,
  tool: { name: string; annotations?: unknown },
): McpToolPolicyResult {
  const ann = annotationsOf(tool.annotations);
  const readOnly = ann.readOnlyHint === true && ann.destructiveHint !== true;
  const r = (decision: McpToolDecision, why: McpToolPolicyResult['why']): McpToolPolicyResult => ({
    decision,
    why,
    readOnly,
    safe: decision === 'ask' && why !== 'confirm' && readOnly,
  });
  if (matchesToolGlob(policy?.deny, tool.name)) return r('deny', 'deny');
  const confirm = matchesToolGlob(policy?.confirm, tool.name);
  if (policy?.allow) {
    const allowed = matchesToolGlob(policy.allow, tool.name);
    if (!allowed && !confirm) return r('deny', 'not-allowed');
    if (!confirm) return r('allow', 'allow');
  }
  if (confirm) return r('ask', 'confirm');
  if (readOnly) return r('allow', 'read-only');
  return r('ask', ann.destructiveHint === true ? 'destructive' : 'no-hints');
}

const ARG_VALUE_MAX = 80;
const ARGS_MAX = 600;

/**
 * One line naming a call's arguments for an approval: top-level keys with each
 * value cut to 80 characters, the whole to 600, every `secrets` string replaced.
 * The caller also runs the host's own redaction over it.
 */
export function summarizeToolArguments(args: unknown, secrets: readonly string[] = []): string {
  const scrub = (s: string): string => {
    let out = s;
    for (const v of secrets) if (v.length >= 4) out = out.split(v).join('[redacted]');
    return out;
  };
  if (args === undefined || args === null) return '(no arguments)';
  if (typeof args !== 'object' || Array.isArray(args)) {
    return cut(scrub(JSON.stringify(args) ?? ''), ARGS_MAX);
  }
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    // Scrub before cutting: a cut could leave half a secret unmatched.
    const text =
      typeof v === 'string'
        ? JSON.stringify(cut(scrub(v), ARG_VALUE_MAX))
        : scrub(JSON.stringify(v) ?? 'undefined');
    parts.push(`${scrub(k)}=${cut(text, ARG_VALUE_MAX)}`);
  }
  return parts.length === 0 ? '(no arguments)' : cut(parts.join(', '), ARGS_MAX);
}

function cut(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 3)}...`;
}
