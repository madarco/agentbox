/**
 * `agentbox mcp` as the hub's MCP library (docs/mcp-servers-plan.md, Phase 1):
 * a TUI bare on a terminal (this PC's servers beside the hub's; upload, set
 * placement, remove) plus `mcp ls|add|rm|test`. Everything goes through the
 * hub's `/api/v1/mcp/*`; nothing here reads custody. A secret value is sent
 * once, on upload or `add --secret`, and never read back.
 */
import { Command, InvalidArgumentError } from 'commander';
import { cancel, confirm, isCancel, log, multiselect, note, select, spinner } from '@clack/prompts';
import { tableSelect, type TableTone } from '@agentbox/cli-kit';
import { tryGetMachineId } from '@agentbox/config';
import {
  BOX_MCP_RUNNERS,
  canonicalMcpJson,
  normalizeMcpRunner,
  type McpPlacement,
} from '@agentbox/core';
import {
  defaultMcpPlacement,
  expandMcpVars,
  scanPcMcpServers,
  splitMcpValues,
  type ScannedMcpServer,
} from '@agentbox/sandbox-core';
import type { McpListingView, McpServerRecordView } from '@agentbox/hub-api';
import { withHubClient } from '../control-plane/with-hub.js';
import type { HubApiClient } from '../control-plane/hub-api-client.js';
import { workspaceHub } from '../lib/workspace-ref.js';
import { MCP_NAME_RE } from '../lib/mcp/selection.js';

type Status = 'only-pc' | 'only-hub' | 'in-sync' | 'differs';

export interface McpRow {
  name: string;
  pc?: ScannedMcpServer;
  hub?: McpServerRecordView;
  status: Status;
}

const STATUS_TEXT: Record<Status, string> = {
  'only-pc': 'Only on this PC',
  'only-hub': 'Only on the hub',
  'in-sync': 'On both',
  differs: 'Differs',
};

/** What a box would run, without where it came from or who may see it. */
function shape(def: {
  transport: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: unknown;
  headers?: unknown;
}): string {
  return canonicalMcpJson({
    transport: def.transport,
    command: def.command,
    args: def.args ?? [],
    url: def.url,
    env: def.env ?? {},
    headers: def.headers ?? {},
  });
}

export function compareMcp(listing: McpListingView, scanned: ScannedMcpServer[]): McpRow[] {
  const rows = new Map<string, McpRow>();
  for (const pc of scanned) rows.set(pc.name, { name: pc.name, pc, status: 'only-pc' });
  for (const hub of listing.servers) {
    const row = rows.get(hub.def.name);
    if (!row) {
      rows.set(hub.def.name, { name: hub.def.name, hub, status: 'only-hub' });
    } else {
      row.hub = hub;
      row.status = shape(row.pc!.def) === shape(hub.def) ? 'in-sync' : 'differs';
    }
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function target(def: {
  transport: string;
  command?: string;
  args?: string[];
  url?: string;
}): string {
  if (def.transport !== 'stdio') return def.url ?? '';
  return [def.command ?? '', ...(def.args ?? [])].join(' ').slice(0, 60);
}

function authCell(r: McpRow): string {
  if (!r.hub) return r.pc && Object.keys(r.pc.secrets).length > 0 ? 'key on PC' : '';
  const missing = r.hub.secrets.filter((s) => !s.set).length;
  if (r.hub.secrets.length === 0) return '';
  return missing > 0 ? 'Key missing' : 'Key set';
}

function placementOf(r: McpRow): McpPlacement {
  return (r.hub?.def.placement ?? r.pc?.def.placement ?? 'box') as McpPlacement;
}

const HEADERS = ['SERVER', 'PLACEMENT', 'STATUS', 'AUTH', 'AGENTS', 'RUNS'];

function cells(r: McpRow): string[] {
  const def = r.hub?.def ?? r.pc!.def;
  const off = r.hub?.def.enabled === false ? ' (off)' : '';
  return [
    r.name + off,
    placementOf(r),
    STATUS_TEXT[r.status],
    authCell(r),
    (r.hub?.def.agents ?? r.pc?.agents ?? []).join(','),
    target(def),
  ];
}

function tones(r: McpRow): (TableTone | undefined)[] {
  const status: TableTone | undefined =
    r.status === 'in-sync' ? 'green' : r.status === 'differs' ? 'yellow' : undefined;
  return [undefined, undefined, status, authCell(r) === 'Key missing' ? 'yellow' : undefined];
}

export async function scanThisPc(): Promise<Awaited<ReturnType<typeof scanPcMcpServers>>> {
  return scanPcMcpServers({
    projectDir: process.cwd(),
    hostId: tryGetMachineId() ?? 'pc',
  });
}

/** The upload body for one scanned server; a server the hub has keeps its placement. */
function uploadBody(
  pc: ScannedMcpServer,
  hub?: McpServerRecordView,
): Record<string, unknown> & {
  name: string;
} {
  return {
    ...pc.def,
    ...(hub ? { placement: hub.def.placement, enabled: hub.def.enabled } : {}),
  };
}

export async function uploadMcp(
  client: HubApiClient,
  rows: McpRow[],
): Promise<{ ok: string[]; failed: string[] }> {
  const ok: string[] = [];
  const failed: string[] = [];
  for (const r of rows) {
    if (!r.pc) continue;
    try {
      await client.putMcpServer(uploadBody(r.pc, r.hub), r.pc.secrets);
      ok.push(r.name);
    } catch (err) {
      failed.push(`${r.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { ok, failed };
}

export function renderMcpTable(rows: McpRow[]): string {
  const all = [HEADERS, ...rows.map(cells)];
  const widths = HEADERS.map((_, i) => Math.max(...all.map((r) => (r[i] ?? '').length)));
  return all
    .map((r) =>
      r
        .map((c, i) => (c ?? '').padEnd(widths[i]!))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

async function loadRows(client: HubApiClient): Promise<{
  rows: McpRow[];
  skipped: string[];
  projectSkipped: Awaited<ReturnType<typeof scanThisPc>>['skipped'];
}> {
  const [listing, scan] = await Promise.all([client.listMcpServers(), scanThisPc()]);
  return {
    rows: compareMcp(listing, scan.servers),
    skipped: scan.skipped.map(
      (s) => `${s.name} (${s.file}${s.scope === 'project' ? ', project' : ''}): ${s.reason}`,
    ),
    projectSkipped: scan.skipped.filter((s) => s.scope === 'project'),
  };
}

const PLACEMENT_HELP: Record<McpPlacement, string> = {
  box: 'runs in the box; its key lands in the box, for that server only',
  hub: 'the hub calls it with the real key (served from a later release)',
  pc: 'runs on your PC (served from a later release)',
};

async function rowMenu(client: HubApiClient, r: McpRow): Promise<void> {
  const def = r.hub?.def ?? r.pc!.def;
  const lines = [
    `status     ${STATUS_TEXT[r.status]}`,
    `placement  ${placementOf(r)}: ${PLACEMENT_HELP[placementOf(r)]}`,
    `runs       ${target(def)}`,
  ];
  if (r.hub && r.hub.secrets.length > 0) {
    lines.push(
      `secrets    ${r.hub.secrets.map((s) => `${s.key} ${s.set ? 'set' : 'missing'}`).join(', ')}`,
    );
  }
  if (r.pc) {
    const project = r.pc.scope === 'project' ? ', project scope: from the checked-out repo' : '';
    lines.push(`from       ${r.pc.file} (${r.pc.agents.join(', ')}${project})`);
  }
  note(lines.join('\n'), r.name);
  const options: { value: string; label: string; hint?: string }[] = [];
  if (r.pc && r.status !== 'in-sync') {
    options.push({ value: 'upload', label: 'Upload to hub', hint: 'with its keys' });
  }
  if (r.hub) {
    options.push({ value: 'placement', label: 'Set placement…' });
    options.push(
      r.hub.def.enabled === false
        ? { value: 'enable', label: 'Turn on', hint: 'boxes get it again' }
        : { value: 'disable', label: 'Turn off', hint: 'no box gets it; kept in the library' },
    );
    options.push({ value: 'remove', label: 'Remove from hub', hint: 'with its keys and bindings' });
  }
  options.push({ value: 'back', label: 'Back' });
  const pick = await select({ message: r.name, options });
  if (isCancel(pick) || pick === 'back') return;
  try {
    if (pick === 'upload') {
      const res = await uploadMcp(client, [r]);
      if (res.failed.length > 0) log.error(res.failed.join('\n'));
      else log.success(`Uploaded ${r.name}`);
    } else if (pick === 'placement') {
      const placement = await select({
        message: `Where ${r.name} runs`,
        initialValue: placementOf(r),
        options: (['box', 'hub', 'pc'] as const).map((p) => ({
          value: p,
          label: p,
          hint: PLACEMENT_HELP[p],
        })),
      });
      if (isCancel(placement)) return;
      await client.patchMcpServer(r.name, { placement });
      log.success(`${r.name}: ${placement}`);
    } else if (pick === 'enable' || pick === 'disable') {
      await client.patchMcpServer(r.name, { enabled: pick === 'enable' });
      log.success(`${r.name} turned ${pick === 'enable' ? 'on' : 'off'}`);
    } else if (pick === 'remove') {
      const yes = await confirm({ message: `Remove ${r.name} and its keys from the hub?` });
      if (isCancel(yes) || !yes) return;
      await client.removeMcpServer(r.name);
      log.success(`Removed ${r.name}`);
    }
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
  }
}

export async function runMcpTui(opts: { local?: boolean } = {}): Promise<void> {
  await withHubClient(
    { ...workspaceHub(), ...(opts.local ? { preferLocal: true } : {}) },
    async (client) => {
      let cursorAt: string | undefined;
      let warned = false;
      for (;;) {
        const s = spinner();
        s.start('Reading this PC and the hub');
        const { rows, skipped, projectSkipped } = await loadRows(client);
        s.stop('MCP servers read');
        if (!warned) {
          for (const line of skipped) log.warn(line);
          warned = true;
        }
        const picked = await tableSelect<string>({
          title: 'MCP servers',
          subtitle: `${String(rows.filter((r) => r.pc).length)} on this PC, ${String(rows.filter((r) => r.hub).length)} on the hub`,
          actions: [
            {
              value: '+upload',
              label: 'Upload to hub…',
              hint: 'servers the hub lacks or has differently',
            },
          ],
          headers: HEADERS,
          priority: [0, 2, 1, 3, 5, 4],
          rows: rows.map((r) => ({ value: r.name, cells: cells(r), tones: tones(r) })),
          emptyText: 'No MCP servers on this PC or on the hub.',
          ...(cursorAt ? { cursorAt } : {}),
        });
        if (picked.kind === 'quit') return;
        if (picked.kind === 'cancel') {
          cancel('Cancelled.');
          process.exitCode = 130;
          return;
        }
        cursorAt = picked.value;
        if (picked.kind === 'row') {
          const row = rows.find((r) => r.name === picked.value);
          if (row) await rowMenu(client, row);
          continue;
        }
        const candidates = rows.filter((r) => r.pc && r.status !== 'in-sync');
        if (candidates.length === 0) {
          log.info('Every server on this PC is on the hub already.');
          continue;
        }
        if (projectSkipped.length > 0) {
          note(
            projectSkipped.map((p) => `${p.name} (${p.file}): ${p.reason}`).join('\n'),
            'Project-scope servers not offered',
          );
        }
        const chosen = await multiselect({
          message: 'Upload these, with their keys',
          options: candidates.map((r) => ({
            value: r.name,
            label: r.pc?.scope === 'project' ? `${r.name} [project]` : r.name,
            // Where it came from: a project entry is the checked-out repo's.
            hint: `${r.pc?.file ?? ''}, ${STATUS_TEXT[r.status]}, ${placementOf(r)}`,
          })),
          required: false,
        });
        if (isCancel(chosen)) continue;
        const res = await uploadMcp(
          client,
          candidates.filter((r) => (chosen as string[]).includes(r.name)),
        );
        if (res.ok.length > 0) log.success(`Uploaded ${res.ok.join(', ')}`);
        if (res.failed.length > 0) log.error(res.failed.join('\n'));
      }
    },
  );
}

/**
 * Static checks of one `box`-placement server (the hub cannot start it: it
 * runs in a box). The problems, empty when it looks runnable.
 */
export function mcpServerProblems(rec: McpServerRecordView): string[] {
  const out: string[] = [];
  const def = rec.def;
  for (const s of rec.secrets) if (!s.set) out.push(`secret ${s.key} has no value`);
  if (def.enabled === false) out.push('it is turned off: no box gets it');
  if (def.transport === 'sse') {
    out.push('the legacy sse transport is not supported in a box; use the http url');
  } else if (def.transport === 'stdio') {
    const cmd = normalizeMcpRunner(def.command ?? '');
    if (!cmd.startsWith('/') && !BOX_MCP_RUNNERS.includes(cmd) && cmd !== 'docker') {
      out.push(
        `'${cmd}' may not exist in the box image (it has ${BOX_MCP_RUNNERS.join(', ')}, docker)`,
      );
    }
  }
  return out;
}

function collectPairs(
  value: string,
  prev: Record<string, string> | undefined,
): Record<string, string> {
  const eq = value.indexOf('=');
  if (eq <= 0) throw new InvalidArgumentError(`'${value}' is not KEY=VALUE`);
  return { ...(prev ?? {}), [value.slice(0, eq)]: value.slice(eq + 1) };
}

function collectList(value: string, prev: string[] | undefined): string[] {
  return [...(prev ?? []), value];
}

interface AddOpts {
  command?: string;
  arg?: string[];
  url?: string;
  env?: Record<string, string>;
  header?: Record<string, string>;
  secret?: Record<string, string>;
  placement?: McpPlacement;
  json?: string;
}

/** The definition and secrets `mcp add` stores. Exported for its test. */
export function addBody(
  name: string,
  opts: AddOpts,
  env: NodeJS.ProcessEnv = process.env,
): { def: Record<string, unknown> & { name: string }; secrets: Record<string, string> } {
  if (!MCP_NAME_RE.test(name)) {
    throw new InvalidArgumentError(
      `'${name}' is not an MCP server name (lowercase letters, digits, '-' and '_')`,
    );
  }
  let base: Record<string, unknown> = {};
  if (opts.json) {
    try {
      base = JSON.parse(opts.json) as Record<string, unknown>;
    } catch {
      throw new InvalidArgumentError(
        '--json must be one server entry as JSON (the claude / .mcp.json shape)',
      );
    }
  }
  const url = opts.url ?? (typeof base.url === 'string' ? base.url : undefined);
  const command = opts.command ?? (typeof base.command === 'string' ? base.command : undefined);
  if (!url && !command) throw new InvalidArgumentError('give --command (stdio) or --url (http)');
  const jsonArgs = Array.isArray(base.args) ? (base.args as unknown[]).map(String) : [];
  // As in the PC scan: a `${VAR}` can only become a secret in env or headers.
  for (const v of [url, command, ...jsonArgs, ...(opts.arg ?? [])]) {
    if (v && expandMcpVars(v, {}).expanded) {
      throw new InvalidArgumentError(
        'a ${VAR} in the command, args or url would put its value where every box can read it; pass it through env or a header with --secret',
      );
    }
  }
  const secrets: Record<string, string> = { ...(opts.secret ?? {}) };
  // A pasted entry's values are split as the PC scan splits them: a token in
  // it must not land in the definition every box and reader sees. `--env` /
  // `--header` are plain by choice; `--secret` is the explicit secret.
  const values = (literal: Record<string, string> | undefined, fromJson: unknown) => {
    const json: Record<string, string> = {};
    const fromEnv = new Set<string>();
    if (fromJson && typeof fromJson === 'object') {
      for (const [k, v] of Object.entries(fromJson as Record<string, unknown>)) {
        if (typeof v !== 'string') continue;
        // `${VAR}` is read from this shell's env, as the agent would, and kept secret.
        const r = expandMcpVars(v, env);
        if (r.unset.length > 0) {
          throw new InvalidArgumentError(
            `${k} reads ${r.unset.map((n) => `\${${n}}`).join(', ')}, which is not set in this shell`,
          );
        }
        json[k] = r.value;
        if (r.expanded) fromEnv.add(k);
      }
    }
    const out: Record<string, unknown> = { ...(splitMcpValues(json, secrets, fromEnv) ?? {}) };
    for (const [k, v] of Object.entries(literal ?? {})) out[k] = { literal: v };
    return out;
  };
  const def: Record<string, unknown> & { name: string } = {
    name,
    source: { kind: 'manual' },
    placement:
      opts.placement ??
      defaultMcpPlacement({
        transport: url ? 'http' : 'stdio',
        ...(command ? { command } : {}),
        ...(url ? { url } : {}),
        args: opts.arg ?? jsonArgs,
      }),
  };
  const secretRefs = Object.fromEntries(Object.keys(secrets).map((k) => [k, { secret: k }]));
  if (url) {
    def.url = url;
    def.transport = base.type === 'sse' ? 'sse' : 'http';
    const headers = { ...values(opts.header, base.headers), ...secretRefs };
    if (Object.keys(headers).length > 0) def.headers = headers;
  } else {
    def.transport = 'stdio';
    def.command = normalizeMcpRunner(command!);
    const args = opts.arg ?? jsonArgs;
    if (args.length > 0) def.args = args;
    const env = { ...values(opts.env, base.env), ...secretRefs };
    if (Object.keys(env).length > 0) def.env = env;
  }
  return { def, secrets };
}

export function addMcpLibraryCommands(cmd: Command): Command {
  cmd
    .command('ls')
    .description("List the hub's MCP servers beside this PC's")
    .option('--json', 'print JSON')
    .action(async (opts: { json?: boolean }) => {
      await withHubClient(workspaceHub(), async (client) => {
        const { rows, skipped } = await loadRows(client);
        if (opts.json) {
          process.stdout.write(
            `${JSON.stringify(
              rows.map((r) => ({
                name: r.name,
                status: r.status,
                placement: placementOf(r),
                hub: r.hub ?? null,
                pc: r.pc
                  ? {
                      def: r.pc.def,
                      file: r.pc.file,
                      agents: r.pc.agents,
                      secretKeys: Object.keys(r.pc.secrets),
                    }
                  : null,
              })),
              null,
              2,
            )}\n`,
          );
          return;
        }
        process.stdout.write(
          rows.length > 0
            ? `${renderMcpTable(rows)}\n`
            : 'No MCP servers on this PC or on the hub.\n',
        );
        for (const line of skipped) process.stderr.write(`skipped ${line}\n`);
      });
    });

  cmd
    .command('add')
    .argument('<name>', 'server name (its key in every agent config)')
    .description('Add or replace an MCP server in the hub library')
    .option('--command <cmd>', 'stdio: the command to run')
    .option('--arg <arg>', 'stdio: an argument (repeatable)', collectList)
    .option('--url <url>', 'http: the server url')
    .option('--env <KEY=VALUE>', 'stdio: a plain env value (repeatable)', collectPairs)
    .option('--header <KEY=VALUE>', 'http: a plain header (repeatable)', collectPairs)
    .option(
      '--secret <KEY=VALUE>',
      'a secret env value or header, stored write-only (repeatable)',
      collectPairs,
    )
    .option('--placement <where>', 'box (default for stdio), hub or pc', (v: string) => {
      if (v !== 'box' && v !== 'hub' && v !== 'pc')
        throw new InvalidArgumentError('box, hub or pc');
      return v as McpPlacement;
    })
    .option('--json <entry>', 'one server entry as JSON (the claude / .mcp.json shape)')
    .action(async (name: string, opts: AddOpts) => {
      const { def, secrets } = addBody(name, opts);
      await withHubClient(workspaceHub(), async (client) => {
        const rec = await client.putMcpServer(def, secrets);
        process.stdout.write(
          `${rec.def.name}: ${rec.def.placement}, ${rec.def.transport}${rec.secrets.length > 0 ? `, secrets ${rec.secrets.map((s) => s.key).join(', ')}` : ''}\n`,
        );
      });
    });

  cmd
    .command('rm')
    .argument('<name>')
    .description('Remove an MCP server from the hub library, with its keys and bindings')
    .option('-y, --yes', 'do not ask')
    .action(async (name: string, opts: { yes?: boolean }) => {
      if (!opts.yes && process.stdin.isTTY) {
        const yes = await confirm({ message: `Remove ${name} and its keys from the hub?` });
        if (isCancel(yes) || !yes) return;
      }
      await withHubClient(workspaceHub(), async (client) => {
        await client.removeMcpServer(name);
        process.stdout.write(`removed ${name}\n`);
      });
    });

  return cmd;
}
