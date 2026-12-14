import { Command } from 'commander';
import { MCP_FORWARD_MARGIN_MS, mcpForwardTimeoutMs } from '@agentbox/core';
import { fetchAgentDescriptorsOrThrow } from '../agent-registry.js';
import { relayMcpForwardFor, runMcpBridge } from '../mcp-bridge.js';
import { relayConnection } from '../mcp-servers/connection.js';
import { registerBoxMcp } from '../mcp-register.js';
import { runMcpAggregator } from '../mcp-servers/aggregator.js';
import {
  fetchMcpServers,
  launchMcpServer,
  mcpRunDir,
  type BoxMcpServer,
} from '../mcp-servers/launch.js';
import { announceAggregator, signalAggregators } from '../mcp-servers/sync.js';

/**
 * `agentbox-ctl mcp` — the AgentBox MCP server over stdio, registered in each
 * agent's MCP config (`mcp register`, also run by the daemon at start). Every
 * message goes to the hub through this box's relay; stdout carries JSON-RPC
 * only, so diagnostics go to stderr.
 */
export const mcpCommand = new Command('mcp')
  .description('AgentBox MCP server over stdio (session history and memory from the hub)')
  .action(async () => {
    await runMcpBridge({
      input: process.stdin,
      output: process.stdout,
      log: (line) => void process.stderr.write(`agentbox-ctl: ${line}\n`),
    });
    process.exit(0);
  });

mcpCommand
  .command('register')
  .description("Register the AgentBox MCP server in every agent's config file in this box")
  .action(async () => {
    let targets;
    try {
      targets = (await fetchAgentDescriptorsOrThrow()).mcpTargets;
    } catch (err) {
      process.stderr.write(
        `mcp: could not read the agent registry: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    }
    const results = await registerBoxMcp(targets);
    for (const r of results) {
      process.stdout.write(
        `${r.agent} ${r.entry}: ${r.outcome}${r.reason ? ` (${r.reason})` : ''} ${r.file}\n`,
      );
    }
    process.exit(results.some((r) => r.outcome === 'skipped') ? 1 : 0);
  });

/** How long ctl waits on one relay-forwarded message for a hub / pc server. */
export function relayWaitMs(server: Pick<BoxMcpServer, 'timeoutMs'>): number {
  return mcpForwardTimeoutMs(server) + MCP_FORWARD_MARGIN_MS;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const logLine = (line: string) => void process.stderr.write(`agentbox-ctl: ${line}\n`);

mcpCommand
  .command('servers')
  .description(
    "This box's library MCP servers behind one stdio server (registered as `servers` in every agent's MCP config)",
  )
  .action(async () => {
    let unannounce: (() => Promise<void>) | null = null;
    // Env files go with this process; awaited before every exit below.
    const cleanups = new Set<() => Promise<void>>();
    const finish = async () => {
      await Promise.allSettled([...cleanups].map((c) => c()));
      await unannounce?.();
      process.exit(0);
    };
    await runMcpAggregator({
      input: process.stdin,
      output: process.stdout,
      fetchSet: fetchMcpServers,
      connect: async (server) => {
        if (server.placement !== 'box') {
          // The relay answers a timeout itself at the server's own limit; the
          // margin leaves room for that answer to travel back.
          return relayConnection((message, client) =>
            relayMcpForwardFor(server.name, { timeoutMs: relayWaitMs(server), client })(message),
          );
        }
        const launched = await launchMcpServer(server, { stderr: process.stderr });
        cleanups.add(launched.cleanup);
        launched.connection.onClose(() => cleanups.delete(launched.cleanup));
        if (launched.missing.length > 0) {
          logLine(`mcp servers: ${server.name} has no value for ${launched.missing.join(', ')}`);
        }
        return launched.connection;
      },
      log: logLine,
      onReady: (agg) => {
        // `agentbox-ctl mcp sync` asks every running aggregator to re-read the
        // set. Registered before the pid file announces this process, so a sync
        // can never reach it while SIGHUP would still end it.
        process.on('SIGHUP', () => void agg.refresh());
        // An agent stops its MCP servers with a signal, not by closing stdin.
        for (const sig of ['SIGTERM', 'SIGINT'] as const) {
          process.on(sig, () => {
            agg.close();
            void finish();
          });
        }
        void mcpRunDir()
          .then((dir) => announceAggregator(dir))
          .then((u) => {
            unannounce = u;
          })
          .catch((err: unknown) => logLine(`mcp servers: ${errText(err)}`));
      },
    });
    await finish();
  });

mcpCommand
  .command('run')
  .argument('<name>', 'library server name')
  .description(
    "Run one of this box's library MCP servers over stdio, with its secrets from the relay (a remote server is bridged to stdio)",
  )
  .action(async (name: string) => {
    let server: BoxMcpServer | undefined;
    try {
      server = (await fetchMcpServers()).servers.find((s) => s.name === name);
    } catch (err) {
      logLine(`mcp run: ${errText(err)}`);
      process.exit(1);
    }
    if (!server) {
      logLine(`mcp run: '${name}' is not one of this box's MCP servers`);
      process.exit(1);
    }
    let launched;
    try {
      launched = await launchMcpServer(server, { stderr: process.stderr });
    } catch (err) {
      logLine(`mcp run: ${errText(err)}`);
      process.exit(1);
    }
    const { connection } = launched;
    connection.onMessage((m) => void process.stdout.write(`${JSON.stringify(m)}\n`));
    const done = new Promise<void>((resolve) => connection.onClose(() => resolve()));
    const { createInterface } = await import('node:readline');
    const rl = createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const t = line.trim();
      if (!t) return;
      try {
        connection.send(JSON.parse(t));
      } catch {
        // not JSON: drop it, as the server would
      }
    });
    rl.on('close', () => connection.close());
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => connection.close());
    await done;
    await launched.cleanup();
    process.exit(0);
  });

mcpCommand
  .command('sync')
  .description(
    "Re-read this box's library MCP servers: re-register the entries and tell running agents' servers to refresh",
  )
  .option('--json', 'print the result as JSON')
  .action(async (opts: { json?: boolean }) => {
    let registered = 0;
    try {
      const targets = (await fetchAgentDescriptorsOrThrow()).mcpTargets;
      registered = (await registerBoxMcp(targets, { log: logLine })).filter(
        (r) => r.outcome !== 'skipped',
      ).length;
    } catch (err) {
      logLine(`mcp sync: could not read the agent registry: ${errText(err)}`);
    }
    let set;
    try {
      set = await fetchMcpServers();
    } catch (err) {
      logLine(`mcp sync: ${errText(err)}`);
      process.exit(1);
    }
    const signalled = await signalAggregators(await mcpRunDir().catch(() => '/nonexistent'));
    const servers = set.servers.map((s) => ({ name: s.name, placement: s.placement }));
    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ library: set.library, servers, registered, signalled })}\n`,
      );
    } else {
      const list = servers.map((s) => `${s.name} (${s.placement})`).join(', ') || 'none';
      process.stdout.write(
        `mcp sync: ${String(servers.length)} server(s): ${list}; ${String(signalled)} running agent session(s) refreshed\n`,
      );
    }
    process.exit(0);
  });

mcpCommand
  .command('test')
  .argument('<name>', 'library server name')
  .description(
    "Start one of this box's library MCP servers, initialize it and list its tools (its secrets never printed)",
  )
  .action(async (name: string) => {
    const fail = (why: string) => {
      process.stdout.write(`${JSON.stringify({ ok: false, name, error: why })}\n`);
      process.exit(1);
    };
    let server: BoxMcpServer | undefined;
    try {
      server = (await fetchMcpServers()).servers.find((s) => s.name === name);
    } catch (err) {
      return fail(errText(err));
    }
    if (!server) return fail(`'${name}' is not one of this box's MCP servers`);
    let launched;
    try {
      launched = await launchMcpServer(server, { stderr: process.stderr });
    } catch (err) {
      return fail(errText(err));
    }
    const { McpChild } = await import('../mcp-servers/aggregator.js');
    const child = new McpChild(server, launched.connection, () => undefined);
    try {
      const init = (await child.request(
        'initialize',
        {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'agentbox-ctl-test', version: '1' },
        },
        120_000,
      )) as { serverInfo?: unknown };
      child.notify('notifications/initialized');
      const list = (await child.request('tools/list', {}, 60_000)) as {
        tools?: { name?: unknown }[];
      };
      const tools = (list.tools ?? []).map((t) => String(t.name));
      process.stdout.write(
        `${JSON.stringify({ ok: true, name, serverInfo: init.serverInfo ?? null, toolCount: tools.length, tools, missing: launched.missing })}\n`,
      );
      child.close();
      await launched.cleanup();
      process.exit(0);
    } catch (err) {
      child.close();
      await launched.cleanup();
      return fail(errText(err));
    }
  });
