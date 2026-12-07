/**
 * The create gate for a project's MCP server requests (docs/mcp-servers-plan.md,
 * Phase 4): `.mcp.json`, claude's per-project servers on this PC and
 * `agentbox.yaml mcp:` only ASK. Read here, on the PC that runs the create,
 * parsed with core's rules (a `${VAR}` stays a reference, a written credential
 * refuses the entry and never leaves this PC), reported to the hub that will
 * own the box, and answered by a person: a yes binds the server to the project
 * on that hub, so the box the create is about to make gets it.
 *
 * Never fails the create: an unreachable hub or a broken file is a line.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { execa } from 'execa';
import {
  describeMcpRequest,
  mcpLibraryName,
  parseMcpRequestEntry,
  printableMcpText,
  stripJsonComments,
  type McpRequestOrigin,
} from '@agentbox/core';
import type { McpRequestView } from '@agentbox/hub-api';
import { withHubTargetQuiet } from '../../control-plane/with-hub.js';

/** A request ready to report: parsed, with no value from anyone's environment. */
export interface LocalMcpRequest {
  name: string;
  origin: McpRequestOrigin;
  def?: Record<string, unknown>;
}

export interface ReadMcpRequestsResult {
  requests: LocalMcpRequest[];
  refused: { name: string; origin: McpRequestOrigin; reason: string }[];
  warnings: string[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

async function readJson(path: string): Promise<{ value?: unknown; broken?: boolean }> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return {};
  }
  try {
    return { value: JSON.parse(stripJsonComments(text)) as unknown };
  } catch {
    return { broken: true };
  }
}

/**
 * Every request of the project at `projectRoot`, first source wins per name:
 * `agentbox.yaml`, then `.mcp.json`, then claude's per-project servers.
 */
export async function readMcpRequests(
  projectRoot: string,
  repoKey: string,
  opts: { hostHome?: string } = {},
): Promise<ReadMcpRequestsResult> {
  const out: ReadMcpRequestsResult = { requests: [], refused: [], warnings: [] };
  const seen = new Map<string, string>();
  const add = (origin: McpRequestOrigin, hostName: string, entry: unknown | undefined): void => {
    const name = mcpLibraryName(hostName);
    if (entry === undefined) {
      if (seen.has(name)) return;
      seen.set(name, 'bind');
      out.requests.push({ name, origin });
      return;
    }
    const parsed = parseMcpRequestEntry(hostName, entry, repoKey);
    if (!parsed.ok) {
      out.refused.push({ name: hostName, origin, reason: parsed.error });
      return;
    }
    const key = JSON.stringify({ ...parsed.value, source: null });
    const prev = seen.get(name);
    if (prev !== undefined) {
      if (prev !== key) {
        out.warnings.push(
          `MCP request ${name} from ${origin} differs from an earlier one of the same name; the first is used`,
        );
      }
      return;
    }
    seen.set(name, key);
    const def: Record<string, unknown> = { ...parsed.value };
    delete def.source;
    out.requests.push({ name, origin, def });
  };

  const { loadMcpSpec, McpConfigError } = await import('@agentbox/ctl');
  try {
    for (const r of await loadMcpSpec(projectRoot, (m) => out.warnings.push(`mcp: ${m}`))) {
      add('agentbox.yaml', r.name, 'bind' in r ? undefined : r.entry);
    }
  } catch (err) {
    if (!(err instanceof McpConfigError)) throw err;
    out.warnings.push(`agentbox.yaml mcp: ${err.message}; its requests are skipped`);
  }

  const dotMcp = await readJson(join(projectRoot, '.mcp.json'));
  if (dotMcp.broken) out.warnings.push('.mcp.json is not valid JSON; its requests are skipped');
  if (isRecord(dotMcp.value) && isRecord(dotMcp.value.mcpServers)) {
    for (const [name, entry] of Object.entries(dotMcp.value.mcpServers)) {
      add('.mcp.json', name, entry ?? {});
    }
  }

  const claude = await readJson(join(opts.hostHome ?? homedir(), '.claude.json'));
  const projects = isRecord(claude.value) ? claude.value.projects : undefined;
  const mine = isRecord(projects) ? projects[projectRoot] : undefined;
  if (isRecord(mine) && isRecord(mine.mcpServers)) {
    for (const [name, entry] of Object.entries(mine.mcpServers)) {
      add('claude-project', name, entry ?? {});
    }
  }
  return out;
}

async function originRepoKey(projectRoot: string): Promise<string | undefined> {
  const r = await execa('git', ['-C', projectRoot, 'remote', 'get-url', 'origin'], {
    reject: false,
  });
  const url = (r.stdout ?? '').trim();
  if (r.exitCode !== 0 || !url) return undefined;
  const { repoKeyAtEdge } = await import('@agentbox/sandbox-core');
  return repoKeyAtEdge(url);
}

export type McpRequestChoice = 'yes' | 'no' | 'later';

async function askOnTerminal(v: McpRequestView): Promise<McpRequestChoice> {
  const { isCancel, note, select } = await import('@clack/prompts');
  const lines = [
    describeMcpRequest({
      name: v.name,
      body: v.kind === 'define' && v.def ? { kind: 'define', def: v.def } : { kind: 'bind' },
    }),
    `from ${v.origin}${v.changed ? ' (changed since it was last answered)' : ''}`,
  ];
  if (v.conflict) lines.push(`a yes is refused now: ${printableMcpText(v.conflict)}`);
  note(
    lines.join('\n'),
    printableMcpText(`MCP server requested by ${v.projectLabel ?? v.project}`),
  );
  const answer = await select<McpRequestChoice>({
    message: printableMcpText(`Give this project's boxes the MCP server ${v.name}?`),
    options: [
      { value: 'yes', label: 'Yes, for this project' },
      { value: 'no', label: "No, don't ask again", hint: 'until the request changes' },
      { value: 'later', label: 'Not now' },
    ],
    initialValue: 'later',
  });
  return isCancel(answer) ? 'later' : answer;
}

export async function runMcpRequestsGate(opts: {
  projectRoot: string;
  url?: string;
  /** `--no-mcp`: the box takes no library server, so there is nothing to ask. */
  skip?: boolean;
  /** A person can answer (a terminal, no `-y`). */
  interactive: boolean;
  announce: (line: string) => void;
  debug?: (line: string) => void;
  /** Tests: the answer per request; the default is a clack select. */
  ask?: (v: McpRequestView) => Promise<McpRequestChoice>;
}): Promise<void> {
  if (opts.skip) return;
  // Names, reasons and labels come from a repo's files: no control characters.
  const announce = (line: string): void => opts.announce(printableMcpText(line));
  try {
    const repoKey = await originRepoKey(opts.projectRoot);
    const peek = await readMcpRequests(opts.projectRoot, repoKey ?? 'local/project');
    for (const w of peek.warnings) announce(w);
    if (peek.requests.length === 0 && peek.refused.length === 0) return;
    for (const r of peek.refused) {
      announce(`MCP server ${r.name} (${r.origin}) is not requested: ${r.reason}`);
    }
    if (peek.requests.length === 0) return;
    if (!repoKey) {
      announce(
        `This project requests MCP server(s) ${peek.requests.map((r) => r.name).join(', ')}, but it has no git remote to bind them to; add one with \`agentbox mcp add\` instead.`,
      );
      return;
    }
    const { resolveHubApiTarget } = await import('../../commands/control-plane.js');
    const target = await resolveHubApiTarget(opts.url, { quiet: true });
    if (!target) {
      opts.debug?.('mcp requests skipped: no hub could be resolved');
      return;
    }
    const reported = await withHubTargetQuiet(target, (client) =>
      client.reportMcpRequests({
        project: repoKey,
        label: basename(opts.projectRoot),
        requests: peek.requests,
      }),
    );
    if (!reported.ok) {
      opts.debug?.(`mcp requests not reported to ${target.url}: ${reported.error}`);
      return;
    }
    for (const r of reported.value.refused) {
      announce(`MCP server ${r.name} is not requested: ${r.reason}`);
    }
    const pending = reported.value.requests.filter((r) => r.state === 'pending');
    if (pending.length === 0) return;
    if (!opts.interactive) {
      announce(
        `This project requests MCP server(s) ${pending.map((r) => r.name).join(', ')}, not approved: answer with \`agentbox mcp requests\` (or in the hub's approvals).`,
      );
      return;
    }
    const ask = opts.ask ?? askOnTerminal;
    for (const v of pending) {
      const choice = await ask(v);
      if (choice === 'later') continue;
      const res = await withHubTargetQuiet(target, (client) =>
        client.answerMcpRequest(v.id, { approve: choice === 'yes' }),
      );
      if (!res.ok) {
        announce(`MCP server ${v.name}: ${res.error}`);
        continue;
      }
      if (choice === 'no') {
        announce(`MCP server ${v.name}: not for this project (asks again if the request changes)`);
        continue;
      }
      announce(`MCP server ${v.name}: bound to this project${missingKeysText(v.name, res.value)}`);
    }
  } catch (err) {
    opts.debug?.(`mcp requests failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * What to do about the keys a yes left unset: the command for an admin (the
 * secrets route is admin-only), who to ask for anyone else. A header secret
 * holds the whole header value (`Bearer ...`), not just the token.
 */
export function missingKeysText(
  name: string,
  res: { missingSecrets: string[]; canSetSecrets: boolean },
): string {
  if (res.missingSecrets.length === 0) return '';
  if (!res.canSetSecrets) {
    return `; a hub admin sets its keys (${res.missingSecrets.join(', ')}) in the library before it can start`;
  }
  return `; set its keys with ${res.missingSecrets.map((k) => `\`agentbox mcp secret ${name} ${k}\``).join(', ')}`;
}
