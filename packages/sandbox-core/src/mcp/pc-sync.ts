/**
 * The PC side of *Pull to Hub* and *Send to <machine>* for MCP servers
 * (docs/mcp-servers-plan.md, Phase 1b), run by the PC relay's `pcmcp.*` host
 * actions.
 *
 * Reading one server out applies the seed's rules (`scanPcMcpServers`): what
 * the seed refuses is refused here, with the same reason. Writing one in goes
 * to the agent configs the user ticked, and fails closed: a file that does not
 * parse, or that we could not write back without changing anything else in it,
 * is left alone and named.
 */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { canonicalMcpJson, type McpServerInput } from '@agentbox/core';
import {
  libraryMcpName,
  scanPcMcpServers,
  type McpScanOptions,
  type ScannedMcpServer,
} from './scan.js';

export type PcMcpReadResult =
  | { kind: 'found'; server: ScannedMcpServer }
  | { kind: 'refused'; reason: string }
  | { kind: 'missing' };

/**
 * One user-scope server of this PC by its library name, read as the seed reads
 * it: values included (the caller hands them to custody and nothing else).
 */
export async function readPcMcpServer(
  name: string,
  opts: Omit<McpScanOptions, 'projectDir'> = {},
): Promise<PcMcpReadResult> {
  const scan = await scanPcMcpServers(opts);
  const server = scan.servers.find((s) => s.name === name && s.scope === 'user');
  if (server) return { kind: 'found', server };
  const skipped = scan.skipped.find(
    (s) => s.scope !== 'project' && libraryMcpName(s.name) === name,
  );
  if (skipped) return { kind: 'refused', reason: `${skipped.file}: ${skipped.reason}` };
  return { kind: 'missing' };
}

export const MCP_INSTALL_TARGETS = ['claude', 'codex', 'opencode', 'mcp.json'] as const;
export type McpInstallTarget = (typeof MCP_INSTALL_TARGETS)[number];

export function isMcpInstallTarget(v: unknown): v is McpInstallTarget {
  return typeof v === 'string' && (MCP_INSTALL_TARGETS as readonly string[]).includes(v);
}

/** The definition with its values resolved: what an agent config holds. */
export interface McpResolvedServer {
  def: McpServerInput;
  env: Record<string, string>;
  headers: Record<string, string>;
}

export type McpInstallAction = 'install' | 'replace' | 'unchanged' | 'refused';

export interface McpInstallPlan {
  target: McpInstallTarget;
  /** `~/`-relative when under the home. */
  file: string;
  action: McpInstallAction;
  reason?: string;
  /** The write lays the file out again (whitespace only; proved before planning). */
  relaid?: boolean;
}

export interface McpInstallOutcome extends McpInstallPlan {
  /** What happened: `installed` / `replaced` / `unchanged`, or `refused` / `failed` with a reason. */
  status: 'installed' | 'replaced' | 'unchanged' | 'refused' | 'failed';
}

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** The entry claude (user scope) and `~/.config/mcp/mcp.json` read. */
function claudeEntry(s: McpResolvedServer): Json {
  const { def } = s;
  if (def.transport === 'stdio') {
    return { type: 'stdio', command: def.command ?? '', args: def.args ?? [], env: s.env };
  }
  return {
    type: def.transport,
    url: def.url ?? '',
    ...(Object.keys(s.headers).length > 0 ? { headers: s.headers } : {}),
  };
}

function opencodeEntry(s: McpResolvedServer): Json {
  const { def } = s;
  const enabled = def.enabled !== false;
  if (def.transport === 'stdio') {
    return {
      type: 'local',
      command: [def.command ?? '', ...(def.args ?? [])],
      ...(Object.keys(s.env).length > 0 ? { environment: s.env } : {}),
      enabled,
    };
  }
  return {
    type: 'remote',
    url: def.url ?? '',
    ...(Object.keys(s.headers).length > 0 ? { headers: s.headers } : {}),
    enabled,
  };
}

function codexEntry(s: McpResolvedServer): Json | string {
  const { def } = s;
  if (def.transport === 'sse') return 'codex has no SSE transport';
  const off = def.enabled === false ? { enabled: false } : {};
  if (def.transport === 'stdio') {
    return {
      command: def.command ?? '',
      args: def.args ?? [],
      ...(Object.keys(s.env).length > 0 ? { env: s.env } : {}),
      ...off,
    };
  }
  return {
    url: def.url ?? '',
    ...(Object.keys(s.headers).length > 0 ? { http_headers: s.headers } : {}),
    ...off,
  };
}

/** An own key: a server named `constructor` is not on every object. */
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/**
 * The text with every whitespace character outside strings removed. For a
 * file whose content survives `JSON.parse` + `JSON.stringify`, this equals
 * `JSON.stringify(JSON.parse(text))`; a duplicate key, an integer past 2^53, a
 * `\u00e9` escape, an escaped `/` or a number like `1.0` all make it differ.
 */
export function jsonWithoutLayout(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === '\\') {
        out += text[i + 1] ?? '';
        i++;
      } else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') out += c;
  }
  return out;
}

const same = (a: unknown, b: unknown): boolean => canonicalMcpJson(a) === canonicalMcpJson(b);

const strMap = (v: unknown): Record<string, string> =>
  isRecord(v)
    ? Object.fromEntries(
        Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'),
      )
    : {};
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/**
 * What an agent config entry runs, read the way the scan reads it, so an entry
 * written by hand (no `type`, no empty `args`) equals the one we would write.
 */
function entryShape(target: McpInstallTarget, e: unknown): string {
  if (!isRecord(e)) return canonicalMcpJson(e);
  if (target === 'opencode') {
    if (e.type === 'remote') {
      return canonicalMcpJson({ url: e.url, headers: strMap(e.headers), on: e.enabled !== false });
    }
    const cmd = strList(e.command);
    return canonicalMcpJson({
      command: cmd[0] ?? '',
      args: cmd.slice(1),
      env: strMap(e.environment),
      on: e.enabled !== false,
    });
  }
  const on = target === 'codex' ? { on: e.enabled !== false } : {};
  if (typeof e.url === 'string') {
    return canonicalMcpJson({
      url: e.url,
      sse: e.type === 'sse',
      headers: strMap(target === 'codex' ? e.http_headers : e.headers),
      ...on,
    });
  }
  return canonicalMcpJson({ command: e.command, args: strList(e.args), env: strMap(e.env), ...on });
}

async function exists(path: string): Promise<boolean> {
  return access(path, constants.F_OK).then(
    () => true,
    () => false,
  );
}

async function readText(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
}

/**
 * Temp file + rename, keeping the file's mode (a new file is 0600). A symlinked
 * config (dotfiles kept in a repo) is written at its target, so the link stays.
 */
async function writeAtomic(linkPath: string, text: string): Promise<void> {
  const path = await realpath(linkPath).catch(() => linkPath);
  const mode = await stat(path).then(
    (s) => s.mode & 0o777,
    () => 0o600,
  );
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.agentbox-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, text, { mode });
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/** The indent a JSON file was written with, or null when it can't be told. */
function jsonIndent(text: string): string | number | null {
  const body = text.trim();
  if (body === '{}' || body === '') return 2;
  const m = /^\{\r?\n([ \t]+)"/.exec(text);
  if (m) return m[1]!;
  return /^\{"/.test(body) ? 0 : null;
}

interface Prepared {
  plan: McpInstallPlan;
  /** The file's text the plan was made against (null: it did not exist). */
  base?: string | null;
  next?: string;
}

/** The key an existing entry is spelled with, for a library name. */
function existingKey(entries: Json, name: string): string | undefined {
  if (hasOwn(entries, name)) return name;
  return Object.keys(entries).find((k) => libraryMcpName(k) === name);
}

function tilde(path: string, home: string): string {
  return path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

async function prepareJson(
  target: McpInstallTarget,
  path: string,
  home: string,
  name: string,
  entry: Json,
  opts: { overwrite: boolean; createIfMissing: boolean; serversKey: (doc: Json) => string },
): Promise<Prepared> {
  const file = tilde(path, home);
  const refuse = (reason: string): Prepared => ({
    plan: { target, file, action: 'refused', reason },
  });
  const base = await readText(path);
  let doc: Json;
  let indent: string | number;
  let relaid = false;
  if (base === null) {
    if (!opts.createIfMissing) return refuse(`${file} does not exist (start the agent once)`);
    doc = {};
    indent = 2;
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(base);
    } catch {
      return refuse(`${file} is not plain JSON (comments, or a syntax error): add it by hand`);
    }
    if (!isRecord(parsed)) return refuse(`${file} is not a JSON object`);
    // A rewrite goes through JSON.parse + JSON.stringify: prove it changes
    // nothing but whitespace before planning one.
    if (jsonWithoutLayout(base) !== JSON.stringify(parsed)) {
      return refuse(
        `${file} would not survive a rewrite unchanged (a duplicate key, a very large number or an escaped character): add it by hand`,
      );
    }
    doc = parsed;
    indent = jsonIndent(base) ?? 2;
    const trailing = base.endsWith('\n') ? '\n' : '';
    if (JSON.stringify(parsed, null, indent) + trailing !== base) relaid = true;
  }
  const key = opts.serversKey(doc);
  const current = doc[key];
  if (current !== undefined && !isRecord(current)) {
    return refuse(`${file}: \`${key}\` is not an object`);
  }
  const entries: Json = { ...(current ?? {}) };
  const have = existingKey(entries, name);
  if (have !== undefined && entryShape(target, entries[have]) === entryShape(target, entry)) {
    return { plan: { target, file, action: 'unchanged' } };
  }
  if (have !== undefined && !opts.overwrite) {
    return refuse(`${file} already has a different '${have}'; use Replace to overwrite it`);
  }
  entries[have ?? name] = entry;
  const next = { ...doc, [key]: entries };
  const trailing = base === null || base.endsWith('\n') ? '\n' : '';
  const text = JSON.stringify(next, null, indent) + trailing;
  // The written file must read back as the old document plus exactly this entry.
  if (!same(JSON.parse(text), next))
    return refuse(`${file} does not read back the same: add it by hand`);
  return {
    plan: {
      target,
      file,
      action: have !== undefined ? 'replace' : 'install',
      ...(relaid ? { relaid: true, reason: 'its whitespace layout is rewritten' } : {}),
    },
    base,
    next: text,
  };
}

async function prepareCodex(
  path: string,
  home: string,
  name: string,
  entry: Json | string,
): Promise<Prepared> {
  const file = tilde(path, home);
  const refuse = (reason: string): Prepared => ({
    plan: { target: 'codex', file, action: 'refused', reason },
  });
  if (typeof entry === 'string') return refuse(entry);
  if (!(await exists(dirname(path))))
    return refuse(`${tilde(dirname(path), home)} does not exist (start codex once)`);
  const base = await readText(path);
  let doc: Json = {};
  if (base !== null) {
    try {
      doc = parseToml(base) as Json;
    } catch {
      return refuse(`${file} is not valid TOML: add it by hand`);
    }
  }
  const servers = doc.mcp_servers;
  if (servers !== undefined && !isRecord(servers)) {
    return refuse(`${file}: \`mcp_servers\` is not a table`);
  }
  const have = servers ? existingKey(servers, name) : undefined;
  if (have !== undefined) {
    if (entryShape('codex', servers![have]) === entryShape('codex', entry))
      return { plan: { target: 'codex', file, action: 'unchanged' } };
    // Rewriting a TOML table in place would lose the file's comments and layout.
    return refuse(
      `${file} already has a different [mcp_servers.${have}]: edit or remove it by hand`,
    );
  }
  const block = stringifyToml({ mcp_servers: { [name]: entry } });
  const text = base ?? '';
  const sep = text === '' ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  const next = `${text}${sep}${block.endsWith('\n') ? block : `${block}\n`}`;
  // The result must be the old document plus exactly this entry.
  let check: Json;
  try {
    check = parseToml(next) as Json;
  } catch {
    return refuse(
      `${file} can not take a new table at its end (an inline mcp_servers?): add it by hand`,
    );
  }
  const expected = { ...doc, mcp_servers: { ...(servers ?? {}), [name]: entry } };
  if (!same(check, expected)) {
    return refuse(`${file}: appending the entry would change other settings: add it by hand`);
  }
  return { plan: { target: 'codex', file, action: 'install' }, base, next };
}

async function opencodePath(home: string): Promise<string> {
  const dir = join(home, '.config', 'opencode');
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    if (await exists(join(dir, name))) return join(dir, name);
  }
  return join(dir, 'opencode.json');
}

export interface McpInstallOptions {
  home?: string;
  overwrite?: boolean;
}

export interface PreparedMcpInstall {
  plans: McpInstallPlan[];
  /** Write every planned change, planned again against the file as it is now. */
  apply(): Promise<McpInstallOutcome[]>;
}

/**
 * Plan writing one server into the ticked agent configs (nothing written yet),
 * so a confirm can name exactly what will change; `apply` then writes it.
 */
export async function prepareMcpInstall(
  server: McpResolvedServer,
  targets: readonly McpInstallTarget[],
  opts: McpInstallOptions = {},
): Promise<PreparedMcpInstall> {
  const home = opts.home ?? homedir();
  const name = server.def.name;
  const overwrite = opts.overwrite === true;
  const paths: Record<McpInstallTarget, string> = {
    claude: join(home, '.claude.json'),
    codex: join(home, '.codex', 'config.toml'),
    opencode: await opencodePath(home),
    'mcp.json': join(home, '.config', 'mcp', 'mcp.json'),
  };
  const prepareOne = async (target: McpInstallTarget): Promise<Prepared> => {
    const path = paths[target];
    // Claude and mcp.json entries have no off switch: an entry there runs.
    if (server.def.enabled === false && (target === 'claude' || target === 'mcp.json')) {
      return {
        plan: {
          target,
          file: tilde(path, home),
          action: 'refused',
          reason: 'it is off on the hub, and this config has no way to write it switched off',
        },
      };
    }
    try {
      return target === 'claude'
        ? await prepareJson(target, path, home, name, claudeEntry(server), {
            overwrite,
            createIfMissing: false,
            serversKey: () => 'mcpServers',
          })
        : target === 'mcp.json'
          ? await prepareJson(target, path, home, name, claudeEntry(server), {
              overwrite,
              createIfMissing: true,
              serversKey: (d) =>
                !hasOwn(d, 'mcpServers') && isRecord(d.servers) ? 'servers' : 'mcpServers',
            })
          : target === 'opencode'
            ? await prepareJson(target, path, home, name, opencodeEntry(server), {
                overwrite,
                createIfMissing: true,
                serversKey: () => 'mcp',
              })
            : await prepareCodex(path, home, name, codexEntry(server));
    } catch (err) {
      return {
        plan: {
          target,
          file: tilde(path, home),
          action: 'refused',
          reason: `could not read it (${err instanceof Error ? err.message : String(err)})`,
        },
      };
    }
  };
  const prepared: { target: McpInstallTarget; p: Prepared }[] = [];
  for (const target of [...new Set(targets)])
    prepared.push({ target, p: await prepareOne(target) });
  return {
    plans: prepared.map((x) => x.p.plan),
    async apply() {
      const out: McpInstallOutcome[] = [];
      for (const { target, p } of prepared) {
        const plan = p.plan;
        if (plan.action === 'refused' || plan.action === 'unchanged' || p.next === undefined) {
          out.push({ ...plan, status: plan.action === 'unchanged' ? 'unchanged' : 'refused' });
          continue;
        }
        try {
          // An agent rewrites its own config all the time (claude: on every
          // start), so the file is planned again now; only a change to what
          // was confirmed for this server refuses.
          const again = await prepareOne(target);
          if (again.plan.action === 'unchanged') {
            out.push({ ...again.plan, status: 'unchanged' });
            continue;
          }
          if (again.plan.action !== plan.action || again.next === undefined) {
            out.push({
              ...plan,
              status: 'refused',
              reason: `${plan.file} changed while the confirm was open${again.plan.reason ? ` (${again.plan.reason})` : ''}; send again`,
            });
            continue;
          }
          await writeAtomic(paths[target], again.next);
          out.push({
            ...again.plan,
            status: again.plan.action === 'replace' ? 'replaced' : 'installed',
          });
        } catch (err) {
          out.push({
            ...plan,
            status: 'failed',
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return out;
    },
  };
}
