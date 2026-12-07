import { mcpServerNameProblem } from '@agentbox/core';
import { parse as parseYaml } from 'yaml';
import { readConfigTexts } from './include.js';

/**
 * The host-side `mcp:` block in `agentbox.yaml`: the MCP servers a project
 * asks for (docs/mcp-servers-plan.md, Phase 4). A request, never a grant: the
 * host CLI asks a person at create time and only a yes binds the server to the
 * project in the hub's library. Same reasoning as `tools:` for parsing it here:
 * the supervisor must accept the key, and `ctl validate` should catch a typo.
 *
 *   mcp:
 *     - linear                      # a library server to bind
 *     - name: docs                  # a server, in the `.mcp.json` entry shape
 *       url: https://example.com/mcp
 *       headers: { Authorization: "Bearer ${DOCS_TOKEN}" }   # a library secret holding the whole value
 *
 * Shape only: whether an entry carries a credential, and what it becomes in
 * the library, is decided by `parseMcpRequestEntry` in `@agentbox/core`.
 */
export type McpYamlRequest =
  | { name: string; bind: true }
  | { name: string; entry: Record<string, unknown> };

export class McpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpConfigError';
  }
}

const ENTRY_KEYS = new Set(['name', 'type', 'command', 'args', 'env', 'url', 'headers']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertName(name: unknown, where: string): string {
  const problem = mcpServerNameProblem(name);
  if (problem) throw new McpConfigError(`${where}: ${problem}`);
  return name as string;
}

function stringMap(v: unknown, where: string): void {
  if (v === undefined) return;
  if (!isPlainObject(v)) throw new McpConfigError(`${where} must be a mapping`);
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') {
      throw new McpConfigError(`${where}.${k} must be a string`);
    }
  }
}

export function parseMcpRaw(raw: unknown): McpYamlRequest[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new McpConfigError('mcp must be a list of server names or server entries');
  }
  const out: McpYamlRequest[] = [];
  const seen = new Set<string>();
  for (const [i, item] of raw.entries()) {
    const where = `mcp[${String(i)}]`;
    let req: McpYamlRequest;
    if (typeof item === 'string') {
      req = { name: assertName(item.trim(), where), bind: true };
    } else if (isPlainObject(item)) {
      const name = assertName(item['name'], `${where}.name`);
      for (const key of Object.keys(item)) {
        if (!ENTRY_KEYS.has(key)) {
          throw new McpConfigError(
            `${where}.${key} is not a known field (allowed: ${[...ENTRY_KEYS].join(', ')})`,
          );
        }
      }
      const hasUrl = item['url'] !== undefined;
      if (hasUrl && typeof item['url'] !== 'string') {
        throw new McpConfigError(`${where}.url must be a string`);
      }
      if (!hasUrl && (typeof item['command'] !== 'string' || item['command'].trim() === '')) {
        throw new McpConfigError(`${where} needs a command or a url`);
      }
      if (hasUrl && item['command'] !== undefined) {
        throw new McpConfigError(`${where} has both a command and a url`);
      }
      if (
        item['args'] !== undefined &&
        (!Array.isArray(item['args']) || !item['args'].every((a) => typeof a === 'string'))
      ) {
        throw new McpConfigError(`${where}.args must be a list of strings`);
      }
      stringMap(item['env'], `${where}.env`);
      stringMap(item['headers'], `${where}.headers`);
      const entry: Record<string, unknown> = { ...item };
      delete entry['name'];
      req = { name, entry };
    } else {
      throw new McpConfigError(`${where} must be a server name or a server entry`);
    }
    if (seen.has(req.name)) throw new McpConfigError(`${where}: '${req.name}' is listed twice`);
    seen.add(req.name);
    out.push(req);
  }
  return out;
}

export function parseMcpSection(text: string): McpYamlRequest[] {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    throw new McpConfigError(
      `yaml parse error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (doc === null || doc === undefined) return [];
  if (!isPlainObject(doc)) throw new McpConfigError('top-level config must be a mapping');
  return parseMcpRaw(doc['mcp']);
}

/**
 * The `mcp:` requests of `<projectRoot>/agentbox.yaml` plus its `include:`s,
 * one per name (the top file wins, then include order). A malformed top block
 * throws; a malformed included one is reported through `onWarn` and skipped.
 */
export async function loadMcpSpec(
  projectRoot: string,
  onWarn: (message: string) => void = () => {},
): Promise<McpYamlRequest[]> {
  const { top, included, warnings } = await readConfigTexts(projectRoot);
  for (const w of warnings) onWarn(w);
  const out: McpYamlRequest[] = [];
  const seen = new Set<string>();
  const add = (reqs: McpYamlRequest[]): void => {
    for (const r of reqs) {
      if (seen.has(r.name)) continue;
      seen.add(r.name);
      out.push(r);
    }
  };
  add(parseMcpSection(top));
  for (const inc of included) {
    try {
      add(parseMcpSection(inc.text));
    } catch (err) {
      if (!(err instanceof McpConfigError)) throw err;
      onWarn(`${inc.file}: ${err.message}; its mcp: requests are skipped`);
    }
  }
  return out;
}
