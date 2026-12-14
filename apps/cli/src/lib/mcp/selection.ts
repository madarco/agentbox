/**
 * The create flags that pick a box's share of the hub's MCP library
 * (docs/mcp-servers-plan.md, Phase 1), shared by `agentbox create` and every
 * `agentbox <agent>`, shaped like the skills flags:
 *
 *   --mcp <names>       only these (comma-separated, repeatable)
 *   --skip-mcp <names>  every bound server but these
 *   --no-mcp            none
 */
import { InvalidArgumentError } from 'commander';
import type { McpSelection } from '@agentbox/core';

export interface McpFlagOptions {
  /** `--mcp a,b` -> names; `--no-mcp` -> false. */
  mcp?: string[] | false;
  skipMcp?: string[];
}

/** Core's rule (`mcpServerNameProblem`): no `__`, which splits `<server>__<tool>`. */
export const MCP_NAME_RE = /^(?!.*__)[a-z0-9][a-z0-9_-]{0,63}$/;

export function collectMcpNames(value: string, prev: string[] | undefined): string[] {
  const names = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const bad = names.find((n) => !MCP_NAME_RE.test(n));
  if (bad !== undefined) {
    throw new InvalidArgumentError(
      `'${bad}' is not an MCP server name (lowercase letters, digits, '-' and '_')`,
    );
  }
  return [...(prev ?? []), ...names];
}

export const MCP_FLAG_HELP = {
  mcp: "give the box only these MCP servers from the hub's library (comma-separated, repeatable)",
  noMcp: "give the box none of the hub's library MCP servers",
  skipMcp: 'give the box every bound library MCP server except these (comma-separated, repeatable)',
} as const;

/** The selection to record on the box; undefined = its bindings alone (the default). */
export function mcpSelectionFromFlags(opts: McpFlagOptions): McpSelection | undefined {
  if (opts.mcp === false) return { none: true };
  const out: McpSelection = {};
  if (Array.isArray(opts.mcp) && opts.mcp.length > 0) out.include = [...opts.mcp];
  if (opts.skipMcp && opts.skipMcp.length > 0) out.exclude = [...opts.skipMcp];
  return Object.keys(out).length > 0 ? out : undefined;
}
