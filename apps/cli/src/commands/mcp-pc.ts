/**
 * `agentbox mcp grant | revoke | grants | test`: the PC side of `pc` placement
 * (docs/mcp-servers-plan.md, "Phase 3 implementation notes").
 *
 * A grant is this machine's decision that a library server may run here, with
 * this PC's own env, for boxes of this project (or every project with
 * `--global`). It is written to a host-only file the relay re-reads on every
 * call; the hub is only read, to show and pin what will run.
 */
import { cancel, confirm, isCancel, log } from '@clack/prompts';
import { Command } from 'commander';
import {
  findMcpGrant,
  mcpDangerousEnvKeys,
  GLOBAL_MCP_GRANTS_FILE,
  mcpGrantPin,
  mcpGrantProjectRoot,
  mcpPinDifferences,
  projectMcpGrantsFile,
  readMcpGrantsFile,
  removeMcpGrant,
  tryGetMachineId,
  writeMcpGrant,
  type McpGrant,
} from '@agentbox/config';
import type { McpServerDef } from '@agentbox/core';
import { PcMcpHost } from '@agentbox/relay';
import { collect } from '../lib/collect.js';
import { resolveHubApiTarget } from './control-plane.js';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;

async function readDef(name: string, local: boolean): Promise<McpServerDef> {
  const target = await resolveHubApiTarget(undefined, local ? { preferLocal: true } : {});
  if (!target) throw new Error('no hub to read the MCP library from (start `agentbox hub`)');
  const res = await fetch(
    `${target.url.replace(/\/+$/, '')}/api/v1/mcp/servers/${encodeURIComponent(name)}`,
    {
      headers: { authorization: `Bearer ${target.apiKey}` },
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (res.status === 404) throw new Error(`no MCP server '${name}' in the hub's library`);
  if (!res.ok) throw new Error(`the hub answered ${String(res.status)}: ${await res.text()}`);
  const rec = (await res.json()) as { def?: McpServerDef };
  if (!rec.def) throw new Error('the hub sent no definition');
  return rec.def;
}

async function scopeFile(global: boolean): Promise<string> {
  return global
    ? GLOBAL_MCP_GRANTS_FILE
    : projectMcpGrantsFile(await mcpGrantProjectRoot(process.cwd()));
}

/** An argument as a shell would need it, so what the user approves reads unambiguously. */
function shellQuote(a: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
}

function describeDef(def: McpServerDef): string[] {
  const lines = [
    def.transport === 'stdio'
      ? `runs: ${[def.command ?? '', ...(def.args ?? [])].map(shellQuote).join(' ')}`
      : `connects to: ${def.url ?? ''} (${def.transport})`,
  ];
  for (const [k, v] of Object.entries(def.env ?? {})) {
    if ('literal' in v) lines.push(`env ${k}=${shellQuote(v.literal)} (set by the hub)`);
  }
  const fromPc = Object.entries(def.env ?? {})
    .filter(([, v]) => 'secret' in v)
    .map(([k]) => k);
  if (fromPc.length > 0) {
    lines.push(`env this PC hands it (its own env, or --env): ${fromPc.join(', ')}`);
  }
  for (const [k, v] of Object.entries(def.headers ?? {})) {
    lines.push(
      'literal' in v
        ? `header ${k}: ${v.literal} (set by the hub)`
        : `header ${k} (this PC supplies it with --header)`,
    );
  }
  if (def.tools?.deny?.length) lines.push(`denied tools: ${def.tools.deny.join(', ')}`);
  if (def.tools?.allow?.length) lines.push(`allowed tools: ${def.tools.allow.join(', ')}`);
  if (def.tools?.confirm?.length) lines.push(`tools to confirm: ${def.tools.confirm.join(', ')}`);
  return lines;
}

function parsePairs(
  values: string[],
  sep: '=' | ':',
  flag: string,
): Record<string, string> | string {
  const out: Record<string, string> = {};
  for (const v of values) {
    const i = v.indexOf(sep);
    const key = i > 0 ? v.slice(0, i).trim() : '';
    if (!KEY_RE.test(key))
      return `${flag} expects ${sep === '=' ? 'KEY=VALUE' : "'Name: value'"}, got '${v}'`;
    out[key] = v.slice(i + 1).trim();
  }
  return out;
}

function fail(msg: string): void {
  log.error(msg);
  process.exitCode = 1;
}

export const mcpGrantCommand = new Command('grant')
  .description(
    "Let a library MCP server in pc placement run on this PC for this project's boxes (host-only; the relay reads only this grant)",
  )
  .argument('<name>', 'the server name in the hub library')
  .allowExcessArguments(false)
  .option('--global', 'grant for every project instead of just this one', false)
  .option(
    '--env <KEY=VALUE>',
    "a PC-side env value for the server; `$NAME` reads this PC's env at call time (repeatable)",
    collect,
    [],
  )
  .option(
    '--header <Name: value>',
    'a PC-side header for a remote server; same `$NAME` expansion (repeatable)',
    collect,
    [],
  )
  .option(
    '--allow-env <KEY>',
    'let the server receive this sensitive env key (SSH_AUTH_SOCK, NODE_OPTIONS, GIT_CONFIG_*, LD_*, ...) when its definition sets it (repeatable)',
    collect,
    [],
  )
  .option(
    '--tool-allow <glob>',
    'only these tools, on top of the hub policy (repeatable)',
    collect,
    [],
  )
  .option(
    '--tool-deny <glob>',
    'never these tools, on top of the hub policy (repeatable)',
    collect,
    [],
  )
  .option('--clear-allow-env', 'drop the sensitive env keys an earlier grant allowed')
  .option('--clear-tools', "drop this PC's own tool policy from an earlier grant")
  .option(
    '--cwd-checkout',
    "run it in the box's checkout on this PC instead of an empty folder (the checkout's content can change what npx / uvx run)",
  )
  .option('--no-cwd-checkout', 'run it in an empty folder of its own (the default)')
  .option('-y, --yes', 'grant without asking', false)
  .option('--local', "read the library from this machine's hub instead of a control box")
  .action(
    async (
      name: string,
      opts: {
        global: boolean;
        env: string[];
        header: string[];
        allowEnv: string[];
        toolAllow: string[];
        toolDeny: string[];
        clearAllowEnv?: boolean;
        clearTools?: boolean;
        /** Undefined: keep what an earlier grant said. */
        cwdCheckout?: boolean;
        yes: boolean;
        local?: boolean;
      },
    ) => {
      if (!NAME_RE.test(name)) return fail(`'${name}' is not a valid MCP server name`);
      const env = parsePairs(opts.env, '=', '--env');
      if (typeof env === 'string') return fail(env);
      const headers = parsePairs(opts.header, ':', '--header');
      if (typeof headers === 'string') return fail(headers);
      for (const k of opts.allowEnv) {
        if (!KEY_RE.test(k)) return fail(`--allow-env expects an env key, got '${k}'`);
      }
      let def: McpServerDef;
      try {
        def = await readDef(name, opts.local === true);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
      if (def.placement !== 'pc') {
        return fail(
          `MCP server '${name}' is in ${def.placement} placement, so it never runs on a PC. Set its placement to pc on the hub first.`,
        );
      }
      const here = tryGetMachineId();
      if (def.pcHostId && here && def.pcHostId !== here) {
        return fail(
          `MCP server '${name}' is set to run on another PC (${def.pcHostId}); grant it there, or change its pcHostId on the hub.`,
        );
      }
      const file = await scopeFile(opts.global);
      const scope = opts.global
        ? 'every project'
        : `this project (${await mcpGrantProjectRoot(process.cwd())})`;
      // A re-grant keeps this PC's own settings (allowed env keys, tool policy,
      // working folder) unless a flag changes them, and says which.
      const previous = (await readMcpGrantsFile(file).catch(() => [])).find((g) => g.name === name);
      const pin = mcpGrantPin(def);
      const pinChanges = previous ? mcpPinDifferences(previous.pin, pin) : [];
      const samePin = previous !== undefined && pinChanges.length === 0;
      // Sensitive env keys were allowed for the program the user saw then: a
      // changed definition needs them typed again.
      const allowEnv =
        opts.allowEnv.length > 0
          ? [...new Set(opts.allowEnv)].sort()
          : opts.clearAllowEnv || !samePin
            ? []
            : (previous?.allowEnv ?? []);
      // Each list on its own: `--tool-deny` alone keeps an `allow` list.
      const base = opts.clearTools ? undefined : previous?.tools;
      const toolAllow = opts.toolAllow.length ? opts.toolAllow : base?.allow;
      const toolDeny = opts.toolDeny.length ? opts.toolDeny : base?.deny;
      const tools: McpGrant['tools'] =
        toolAllow !== undefined || toolDeny?.length
          ? {
              ...(toolAllow !== undefined ? { allow: toolAllow } : {}),
              ...(toolDeny?.length ? { deny: toolDeny } : {}),
            }
          : undefined;
      const cwdCheckout =
        opts.cwdCheckout === undefined ? previous?.cwd === 'checkout' : opts.cwdCheckout;
      const dangerous = mcpDangerousEnvKeys(def, { allowEnv });
      if (dangerous.length > 0) {
        return fail(
          `MCP server '${name}' sets ${dangerous.join(', ')}, which can change how a program loads or let it reach this PC's keys. Grant it only if you mean to, with --allow-env ${dangerous.join(' --allow-env ')}.`,
        );
      }
      const describeTools = (t: McpGrant['tools']): string =>
        t
          ? [
              ...(t.allow ? [`only ${t.allow.length ? t.allow.join(', ') : '(no tool)'}`] : []),
              ...(t.deny?.length ? [`never ${t.deny.join(', ')}`] : []),
            ].join('; ')
          : 'none';
      const extra = [
        ...allowEnv.map((k) => `this PC hands it ${k} (--allow-env)`),
        ...(tools ? [`this PC's own tool policy: ${describeTools(tools)}`] : []),
        cwdCheckout
          ? "runs in the box's checkout on this PC"
          : 'runs in an empty folder of its own (the checkout is offered as its root)',
      ];
      if (previous) {
        if (pinChanges.length > 0) {
          extra.push(`the definition changed since the last grant: ${pinChanges.join(', ')}`);
          if (previous.allowEnv?.length && opts.allowEnv.length === 0) {
            extra.push(
              `the sensitive env keys allowed before (${previous.allowEnv.join(', ')}) are not carried over: pass --allow-env again`,
            );
          }
        }
        const changes: string[] = [];
        const was = previous.allowEnv ?? [];
        if (was.join(',') !== allowEnv.join(',')) {
          changes.push(
            `allowed env keys: ${was.join(', ') || 'none'} -> ${allowEnv.join(', ') || 'none'}`,
          );
        }
        if (JSON.stringify(previous.tools ?? null) !== JSON.stringify(tools ?? null)) {
          changes.push(`tool policy: ${describeTools(previous.tools)} -> ${describeTools(tools)}`);
        }
        if ((previous.cwd === 'checkout') !== cwdCheckout) {
          changes.push(
            `working folder: ${previous.cwd === 'checkout' ? 'checkout' : 'its own'} -> ${cwdCheckout ? 'checkout' : 'its own'}`,
          );
        }
        extra.push(
          changes.length
            ? `changed from the last grant: ${changes.join('; ')}`
            : "this PC's settings are kept from the last grant",
        );
      }
      log.info(
        [
          `MCP server '${name}', for ${scope}:`,
          ...[...describeDef(def), ...extra].map((l) => `  ${l}`),
        ].join('\n'),
      );
      if (!opts.yes) {
        if (!(process.stdin.isTTY && process.stdout.isTTY)) {
          return fail('not a terminal: pass --yes to grant without asking');
        }
        const ok = await confirm({
          message: `Run it on this PC, with this PC's own env, when a box asks?`,
          initialValue: false,
        });
        if (isCancel(ok) || !ok) {
          cancel('not granted');
          process.exitCode = 1;
          return;
        }
      }
      // PC-side env and header values are kept too, unless new ones are given
      // or the program itself changed: a different command or url must not
      // inherit this PC's keys without them being named again.
      const keptEnv = samePin ? previous.env : undefined;
      const keptHeaders = samePin ? previous.headers : undefined;
      if (previous && !samePin && (previous.env || previous.headers)) {
        log.warn(
          `the definition changed since the last grant, so its PC-side values (${[
            ...Object.keys(previous.env ?? {}),
            ...Object.keys(previous.headers ?? {}),
          ].join(', ')}) are not carried over: pass them again with --env / --header`,
        );
      }
      const grant: McpGrant = {
        name,
        pin,
        ...(Object.keys(env).length > 0 ? { env } : keptEnv ? { env: keptEnv } : {}),
        ...(Object.keys(headers).length > 0
          ? { headers }
          : keptHeaders
            ? { headers: keptHeaders }
            : {}),
        ...(allowEnv.length > 0 ? { allowEnv } : {}),
        ...(tools ? { tools } : {}),
        ...(cwdCheckout ? { cwd: 'checkout' as const } : {}),
        approvedAt: new Date().toISOString(),
      };
      try {
        await writeMcpGrant(file, grant);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
      log.success(
        `granted ${name} on this PC (${opts.global ? 'all projects' : 'this project'}) in ${file}`,
      );
    },
  );

export const mcpRevokeCommand = new Command('revoke')
  .description('Remove a grant: boxes can no longer run the server on this PC')
  .argument('<name>', 'the server name')
  .allowExcessArguments(false)
  .option('--global', "remove the global grant instead of this project's", false)
  .action(async (name: string, opts: { global: boolean }) => {
    if (!NAME_RE.test(name)) return fail(`'${name}' is not a valid MCP server name`);
    const file = await scopeFile(opts.global);
    try {
      if (!(await removeMcpGrant(file, name))) {
        return fail(`no ${opts.global ? 'global' : 'project'} grant for ${name} in ${file}`);
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
    log.success(`removed the grant for ${name}`);
  });

export const mcpGrantsCommand = new Command('grants')
  .description(
    'List the MCP grants on this PC that apply to this project, and name a broken grant file',
  )
  .allowExcessArguments(false)
  .action(async () => {
    const projectFile = await scopeFile(false);
    for (const [label, file] of [
      ['project', projectFile],
      ['global', GLOBAL_MCP_GRANTS_FILE],
    ] as const) {
      try {
        const grants = await readMcpGrantsFile(file);
        for (const g of grants) {
          const what =
            g.pin.transport === 'stdio'
              ? [g.pin.command ?? '', ...(g.pin.args ?? [])].map(shellQuote).join(' ')
              : (g.pin.url ?? '');
          const notes = [
            ...(g.allowEnv?.length ? [`allow-env ${g.allowEnv.join(',')}`] : []),
            ...(g.tools ? ['pc tool policy'] : []),
            ...(g.cwd === 'checkout' ? ['cwd checkout'] : []),
          ];
          process.stdout.write(
            `${g.name}  ${label}  ${what}${notes.length ? `  (${notes.join('; ')})` : ''}\n`,
          );
        }
      } catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 1;
      }
    }
  });

/**
 * `agentbox mcp test` for a `pc` server: started on this PC as a box would start
 * it (grant check included), `initialize` + `tools/list`. The hub cannot test a
 * server that runs on a PC, so `mcp test` (mcp-hub.ts) hands these here.
 */
export async function testPcServer(name: string, def: McpServerDef): Promise<boolean> {
  const here = tryGetMachineId();
  if (def.pcHostId && def.pcHostId !== here) {
    fail(
      `MCP server '${name}' runs on another PC (${def.pcHostId}), not this one: run \`agentbox mcp test ${name}\` there.`,
    );
    return false;
  }
  const folder = await mcpGrantProjectRoot(process.cwd());
  const host = new PcMcpHost({ log: (l) => process.stderr.write(`${l}\n`) });
  const signal = (): AbortSignal => AbortSignal.timeout(60_000);
  const call = (id: number, method: string, params?: unknown) =>
    host.handle(
      {
        boxId: 'mcp-test',
        def,
        message: { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) },
        folder,
      },
      signal(),
    ) as Promise<{ result?: Record<string, unknown>; error?: { message: string } }>;
  try {
    const match = await findMcpGrant(name, folder);
    const init = await call(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'agentbox-mcp-test', version: '1' },
    });
    if (init.error) {
      fail(`initialize failed: ${init.error.message}`);
      return false;
    }
    const info = (init.result?.serverInfo ?? {}) as { name?: string; version?: string };
    const list = await call(2, 'tools/list');
    if (list.error) {
      fail(`tools/list failed: ${list.error.message}`);
      return false;
    }
    const tools = ((list.result?.tools ?? []) as { name?: string }[]).map((t) => t.name ?? '?');
    log.success(
      `${name} on this PC: ${info.name ?? 'server'} ${info.version ?? ''} answered, ${String(tools.length)} tool(s) (grant: ${match?.scope ?? 'none'})`,
    );
    if (tools.length > 0) process.stdout.write(`${tools.join('\n')}\n`);
    return true;
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
    return false;
  } finally {
    await host.close();
  }
}
