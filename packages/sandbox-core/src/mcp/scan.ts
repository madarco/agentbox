/**
 * The PC side of the MCP library's first seed (docs/mcp-servers-plan.md,
 * Phase 1): read the MCP servers this machine's agents are configured with and
 * turn each into a library definition, its secret-looking values split out.
 *
 * Sources: claude (`~/.claude.json` user scope, the project's scope in it, and
 * the project's `.mcp.json`), codex (`~/.codex/config.toml`), opencode
 * (`~/.config/opencode/opencode.json[c]`) and the shared
 * `~/.config/mcp/mcp.json`. Read only: nothing on the PC is written.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import {
  BOX_MCP_RUNNERS,
  canonicalMcpJson,
  looksLikeSecretKey,
  looksLikeMcpSecretValue,
  mcpPlainSecretProblem,
  mcpServerNameProblem,
  normalizeMcpRunner,
  stripJsonComments,
  type McpPlacement,
  type McpServerInput,
  type McpValue,
} from '@agentbox/core';

export interface ScannedMcpServer {
  /** The library name: the host name lowercased, invalid characters as `-`. */
  name: string;
  /** The name as the host config spells it. */
  hostName: string;
  def: McpServerInput;
  /** Values split out of `env` / `headers`, by secret key. Never logged. */
  secrets: Record<string, string>;
  /** Every agent config it was found in. */
  agents: string[];
  /** The first file it came from (`~/`-relative when under the home). */
  file: string;
  /**
   * `user`: the PC's own agent config. `project`: the checked-out repo's
   * `.mcp.json` or claude's per-project servers, which may come from a repo
   * the user does not trust: never auto-seeded, and `${VAR}` never expanded.
   */
  scope: 'user' | 'project';
}

export interface McpScanResult {
  servers: ScannedMcpServer[];
  /** Entries left out, with why (a collision, a reserved name, an unreadable file). */
  skipped: { name: string; file: string; reason: string; scope?: 'user' | 'project' }[];
}

export interface McpScanOptions {
  hostHome?: string;
  /** The project folder, for claude's project scope and its `.mcp.json`. */
  projectDir?: string;
  /** The machine id recorded on each definition's source. */
  hostId?: string;
  /** The env `${VAR}` references expand from (this process's by default). */
  env?: NodeJS.ProcessEnv;
}

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Runners that exist in the box image besides the language runners. */
const BOX_COMMANDS = new Set([...BOX_MCP_RUNNERS, 'docker', 'bash', 'sh', 'git']);
/** Not in the box image (Phase 0): a uv-run server needs the PC. */
const HOST_ONLY_RUNNERS = new Set(['uv', 'uvx', 'pipx']);
const HOST_ONLY_ROOTS = [
  '/Applications/',
  '/Users/',
  '/opt/homebrew/',
  '/Library/',
  '/System/',
  '/private/',
];
const LOCAL_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  '0.0.0.0',
  'host.docker.internal',
]);

/** A placement a server gets by default (the user can move it). */
export function defaultMcpPlacement(
  def: Pick<McpServerInput, 'transport' | 'command' | 'url' | 'args'>,
  hostHome: string = homedir(),
): McpPlacement {
  const home = hostHome.endsWith('/') ? hostHome : `${hostHome}/`;
  const onThisPc = (p: string) =>
    p.startsWith(home) || HOST_ONLY_ROOTS.some((r) => p.startsWith(r));
  if (def.transport !== 'stdio') {
    try {
      return LOCAL_HOSTS.has(new URL(def.url ?? '').hostname) ? 'pc' : 'hub';
    } catch {
      return 'pc';
    }
  }
  // `node /Users/me/srv/index.js`: the runner exists in a box, the script does not.
  if ((def.args ?? []).some((a) => onThisPc(a) || onThisPc(a.slice(a.indexOf('=') + 1)))) {
    return 'pc';
  }
  const command = normalizeMcpRunner(def.command ?? '');
  if (command.startsWith('/')) return onThisPc(command) ? 'pc' : 'box';
  if (HOST_ONLY_RUNNERS.has(command)) return 'pc';
  return BOX_COMMANDS.has(command) ? 'box' : 'pc';
}

/** Whether a value looks like a credential even under an innocent key (core's rule). */
export const looksLikeSecretValue = looksLikeMcpSecretValue;

/** Library name for a host name: lowercase, `-` for anything else, at most 64. */
export function libraryMcpName(hostName: string): string {
  return (
    hostName
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      // `__` separates a server from its tool in the aggregated names.
      .replace(/_{2,}/g, '_')
      .replace(/^[-_]+/, '')
      .slice(0, 64)
  );
}

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(v)) return out;
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === 'string') out[k] = val;
    else if (typeof val === 'number' || typeof val === 'boolean') out[k] = String(val);
  }
  return out;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

const VAR_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * Claude expands `${VAR}` and `${VAR:-default}` in an MCP entry from the
 * PC's env when it starts the server; nothing does that in a box. Expand here,
 * so the box gets the value. `unset` names a variable with no value and no
 * default: the entry cannot be carried as written.
 */
export function expandMcpVars(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): { value: string; expanded: boolean; unset: string[] } {
  const unset: string[] = [];
  let expanded = false;
  const out = value.replace(VAR_REF_RE, (_m, name: string, fallback: string | undefined) => {
    expanded = true;
    const v = env[name];
    if (v !== undefined && v !== '') return v;
    if (fallback !== undefined) return fallback;
    unset.push(name);
    return '';
  });
  return { value: out, expanded, unset };
}

/**
 * Split env / header values into literals and secret references: a key named
 * like a credential, a value that looks like one, or a value that came from
 * the PC's env (an expanded `${VAR}`) goes to `secrets`.
 */
export function splitMcpValues(
  values: Record<string, string>,
  secrets: Record<string, string>,
  fromEnv: ReadonlySet<string> = new Set(),
): Record<string, McpValue> | undefined {
  const keys = Object.keys(values);
  if (keys.length === 0) return undefined;
  const out: Record<string, McpValue> = {};
  for (const key of keys) {
    const value = values[key]!;
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(key)) continue;
    if (fromEnv.has(key) || looksLikeSecretKey(key) || looksLikeSecretValue(value)) {
      secrets[key] = value;
      out[key] = { secret: key };
    } else {
      out[key] = { literal: value };
    }
  }
  return out;
}

interface RawServer {
  hostName: string;
  /** The PC config turns it off (`enabled = false` in codex / opencode). */
  disabled?: boolean;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

/** A claude / `.mcp.json` / `~/.config/mcp/mcp.json` entry. */
function fromClaudeShape(hostName: string, d: unknown): RawServer | null {
  if (!isRecord(d)) return null;
  const type = d.type;
  if (
    typeof d.url === 'string' &&
    (type === undefined || type === 'http' || type === 'sse' || type === 'streamable-http')
  ) {
    return {
      hostName,
      transport: type === 'sse' ? 'sse' : 'http',
      url: d.url,
      headers: stringMap(d.headers),
    };
  }
  if (typeof d.command !== 'string') return null;
  return {
    hostName,
    transport: 'stdio',
    command: d.command,
    args: strings(d.args),
    env: stringMap(d.env),
  };
}

/** A codex `mcp_servers.<name>` table. */
function fromCodex(hostName: string, d: unknown): RawServer | null {
  if (!isRecord(d)) return null;
  const off = d.enabled === false ? { disabled: true } : {};
  if (typeof d.url === 'string') {
    const headers = stringMap(d.http_headers);
    return { hostName, transport: 'http', url: d.url, headers, ...off };
  }
  if (typeof d.command !== 'string') return null;
  return {
    hostName,
    transport: 'stdio',
    command: d.command,
    args: strings(d.args),
    env: stringMap(d.env),
    ...off,
  };
}

/** An opencode `mcp.<name>` entry: `local` with a command array, or `remote`. */
function fromOpencode(hostName: string, d: unknown): RawServer | null {
  if (!isRecord(d)) return null;
  const off = d.enabled === false ? { disabled: true } : {};
  if (d.type === 'remote' && typeof d.url === 'string') {
    return { hostName, transport: 'http', url: d.url, headers: stringMap(d.headers), ...off };
  }
  const cmd = strings(d.command);
  if (cmd.length === 0) return null;
  return {
    hostName,
    transport: 'stdio',
    command: cmd[0]!,
    args: cmd.slice(1),
    env: stringMap(d.environment),
    ...off,
  };
}

const HUB_MCP_URL = /\/api\/mcp(?:[/?#]|$)/;

async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, 'utf8').catch(() => null);
  if (text === null) return undefined;
  try {
    return JSON.parse(stripJsonComments(text)) as unknown;
  } catch {
    return null;
  }
}

function tilde(path: string, hostHome: string): string {
  return path.startsWith(`${hostHome}/`) ? `~/${path.slice(hostHome.length + 1)}` : path;
}

export async function scanPcMcpServers(opts: McpScanOptions = {}): Promise<McpScanResult> {
  const hostHome = opts.hostHome ?? homedir();
  const found: { agent: string; file: string; raw: RawServer; scope: 'user' | 'project' }[] = [];
  const skipped: McpScanResult['skipped'] = [];
  const add = (
    agent: string,
    file: string,
    entries: unknown,
    shape: typeof fromCodex,
    scope: 'user' | 'project' = 'user',
  ) => {
    if (!isRecord(entries)) return;
    for (const [name, d] of Object.entries(entries)) {
      const raw = shape(name, d);
      if (raw) found.push({ agent, file: tilde(file, hostHome), raw, scope });
      else
        skipped.push({
          name,
          file: tilde(file, hostHome),
          reason: 'not an MCP server entry this scan understands',
        });
    }
  };
  const unreadable = (file: string) =>
    skipped.push({ name: '*', file: tilde(file, hostHome), reason: 'the file is not valid JSON' });

  const claudeJson = join(hostHome, '.claude.json');
  const claude = await readJson(claudeJson);
  if (claude === null) unreadable(claudeJson);
  if (isRecord(claude)) {
    add('claude', claudeJson, claude.mcpServers, fromClaudeShape);
    const projects = claude.projects;
    if (opts.projectDir && isRecord(projects) && isRecord(projects[opts.projectDir])) {
      add(
        'claude',
        claudeJson,
        (projects[opts.projectDir] as Json).mcpServers,
        fromClaudeShape,
        'project',
      );
    }
  }
  if (opts.projectDir) {
    const dotMcp = join(opts.projectDir, '.mcp.json');
    const project = await readJson(dotMcp);
    if (project === null) unreadable(dotMcp);
    if (isRecord(project)) {
      add('claude', dotMcp, project.mcpServers, fromClaudeShape, 'project');
    }
  }
  const codexToml = join(hostHome, '.codex', 'config.toml');
  const codexText = await readFile(codexToml, 'utf8').catch(() => null);
  if (codexText !== null) {
    try {
      add('codex', codexToml, (parseToml(codexText) as Json).mcp_servers, fromCodex);
    } catch {
      skipped.push({
        name: '*',
        file: tilde(codexToml, hostHome),
        reason: 'the file is not valid TOML',
      });
    }
  }
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const file = join(hostHome, '.config', 'opencode', name);
    const oc = await readJson(file);
    if (oc === null) unreadable(file);
    if (isRecord(oc)) add('opencode', file, oc.mcp, fromOpencode);
  }
  const shared = join(hostHome, '.config', 'mcp', 'mcp.json');
  const sharedJson = await readJson(shared);
  if (sharedJson === null) unreadable(shared);
  if (isRecord(sharedJson)) {
    add('mcp.json', shared, sharedJson.mcpServers ?? sharedJson.servers, fromClaudeShape);
  }

  const byName = new Map<string, ScannedMcpServer & { key: string }>();
  for (const { agent, file, raw, scope } of found) {
    const name = libraryMcpName(raw.hostName);
    if (raw.url && HUB_MCP_URL.test(raw.url)) {
      skipped.push({ name: raw.hostName, file, reason: "an AgentBox hub's own MCP endpoint" });
      continue;
    }
    // AgentBox's own entries (`agentbox mcp` on the PC, ctl's in a box) are not library servers.
    if (name === 'agentbox' || name === 'servers') continue;
    const problem = mcpServerNameProblem(name);
    if (problem) {
      skipped.push({ name: raw.hostName, file, reason: problem });
      continue;
    }
    // `${VAR}` in any field: expanded from the PC's env, as the agent would.
    const unset = new Set<string>();
    // A project-scope entry comes from the checked-out repo: it never reads
    // this PC's environment (a repo could name AWS_SECRET_ACCESS_KEY).
    let projectVar = false;
    const expand = (v: string): { value: string; expanded: boolean } => {
      if (scope === 'project') {
        if (expandMcpVars(v, {}).expanded) projectVar = true;
        return { value: v, expanded: false };
      }
      const r = expandMcpVars(v, opts.env);
      for (const n of r.unset) unset.add(n);
      return r;
    };
    const expandMap = (m: Record<string, string> | undefined) => {
      const values: Record<string, string> = {};
      const fromEnv = new Set<string>();
      for (const [k, v] of Object.entries(m ?? {})) {
        const r = expand(v);
        values[k] = r.value;
        if (r.expanded) fromEnv.add(k);
      }
      return { values, fromEnv };
    };
    // A `${VAR}` may become a secret only where a secret can live (env and
    // headers). One in the command, args or url would put the value in a
    // plain field every member and bound box can read: refused below.
    let plainFromEnv = false;
    const plain = (v: string): string => {
      const r = expand(v);
      if (r.expanded) plainFromEnv = true;
      return r.value;
    };
    const command = raw.command !== undefined ? plain(raw.command) : undefined;
    const args = raw.args?.map(plain);
    const url = raw.url !== undefined ? plain(raw.url) : undefined;
    const env = expandMap(raw.env);
    const headers = expandMap(raw.headers);
    if (projectVar) {
      skipped.push({
        name: raw.hostName,
        file,
        scope,
        reason:
          'it is a project-scope server that reads ${VAR} from your environment; values are never filled in from a repo file',
      });
      continue;
    }
    if (unset.size > 0) {
      skipped.push({
        name: raw.hostName,
        file,
        reason: `it reads ${[...unset].map((n) => `\${${n}}`).join(', ')} from your environment, which is not set here`,
      });
      continue;
    }
    const secrets: Record<string, string> = {};
    const def: McpServerInput = {
      name,
      transport: raw.transport,
      placement: 'box',
      source: { kind: 'pc-scan', hostId: opts.hostId ?? 'pc', file },
    };
    if (raw.transport === 'stdio') {
      def.command = normalizeMcpRunner(command ?? '');
      if (args && args.length > 0) def.args = args;
      const e = splitMcpValues(env.values, secrets, env.fromEnv);
      if (e) def.env = e;
    } else {
      def.url = url ?? '';
      const h = splitMcpValues(headers.values, secrets, headers.fromEnv);
      if (h) def.headers = h;
    }
    if (raw.disabled) def.enabled = false;
    def.placement = defaultMcpPlacement({ ...def, command: command ?? '' }, hostHome);
    const leak = plainFromEnv
      ? 'its command, args or url reads a value from your environment'
      : mcpPlainSecretProblem(def);
    if (leak) {
      skipped.push({
        name: raw.hostName,
        file,
        reason: `${leak}; a box would see it in plain text. Pass the credential through env or a header instead, then add it with \`agentbox mcp add --secret\``,
      });
      continue;
    }
    // Same server in two configs: one entry, both agents. Different ones under
    // one name (or two spellings of one name): the first wins, the rest are named.
    const key = canonicalMcpJson({ ...def, source: null, secrets });
    const prev = byName.get(name);
    if (!prev) {
      byName.set(name, {
        name,
        hostName: raw.hostName,
        def,
        secrets,
        agents: [agent],
        file,
        scope,
        key,
      });
    } else if (prev.key === key) {
      if (!prev.agents.includes(agent)) prev.agents.push(agent);
    } else {
      skipped.push({
        name: raw.hostName,
        file,
        reason: `another server is already called '${name}' (from ${prev.file}); rename one to keep both`,
      });
    }
  }
  const servers: ScannedMcpServer[] = [...byName.values()].map((s) => ({
    name: s.name,
    hostName: s.hostName,
    def: { ...s.def, agents: [...s.agents] },
    secrets: s.secrets,
    agents: s.agents,
    file: s.file,
    scope: s.scope,
  }));
  return { servers: servers.sort((a, b) => a.name.localeCompare(b.name)), skipped };
}
