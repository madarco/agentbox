import { Command } from 'commander';
import { runMcpStdioBridge, type McpForward } from '@agentbox/core';
import { resolveHubApiTarget } from './control-plane.js';
import { mcpSyncCommand } from './mcp-box.js';
import { mcpLoginCommand, mcpTestCommand } from './mcp-hub.js';
import { addMcpLibraryCommands, runMcpTui } from './mcp-library.js';
import { mcpGrantCommand, mcpGrantsCommand, mcpRevokeCommand } from './mcp-pc.js';
import { mcpRequestsCommand, mcpSecretCommand } from './mcp-requests.js';

/** A tool call reads the hub's store; anything slower is a hub that is not there. */
const REQUEST_TIMEOUT_MS = 60_000;

/** POST one message to `<hub>/api/mcp`; the hub's reply, or null for a notification. */
export function hubMcpForward(target: { url: string; apiKey: string }): McpForward {
  const endpoint = `${target.url.replace(/\/+$/, '')}/api/mcp`;
  return async (message) => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${target.apiKey}`,
        // Reading a skill's files (`skill_get`) is a custody byte read on the
        // hub: an enrolled device's own token passes it, as for `skills --download`.
        'x-agentbox-admin-token': target.apiKey,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 202) return null;
    const text = await res.text();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`the hub answered ${String(res.status)} with no JSON-RPC body`);
    }
  };
}

/**
 * `agentbox mcp` — the hub's MCP server (past sessions and agent memory) as a
 * stdio server for an agent on this PC; on a terminal, the MCP library TUI
 * (`mcp-library.ts`, with `mcp ls|add|rm|test`). Register it with the agent's own MCP
 * command (`claude mcp add agentbox -- agentbox mcp`). The hub credential is
 * read here at run time, so it never lands in the agent's config file, which
 * AgentBox copies into boxes.
 */
export const mcpCommand = new Command('mcp')
  .description(
    "The hub's MCP server library (a TUI on a terminal; ls, add, rm, test, requests, secret, sync <box>). Spawned by an agent (no terminal), serves the hub's MCP tools over stdio",
  )
  .option('--local', "use this machine's hub instead of a configured control box")
  // Without it the parent swallows a subcommand's own options.
  .enablePositionalOptions()
  .action(async (opts: { local?: boolean }) => {
    // A person at a terminal gets the library TUI; an agent spawning
    // `agentbox mcp` (pipes, no TTY) gets the stdio server, as it always did.
    if (process.stdin.isTTY && process.stdout.isTTY) {
      await runMcpTui({ ...(opts.local ? { local: true } : {}) });
      return;
    }
    // stdout carries JSON-RPC only: every diagnostic goes to stderr.
    const target = await resolveHubApiTarget(undefined, {
      quiet: true,
      ...(opts.local ? { preferLocal: true } : {}),
    });
    if (!target) {
      process.stderr.write(
        'agentbox mcp: no hub to reach. Start the local hub (`agentbox hub`) or run `agentbox hub login`.\n',
      );
      process.exit(1);
    }
    await runMcpStdioBridge({
      input: process.stdin,
      output: process.stdout,
      forward: hubMcpForward(target),
      log: (line) => void process.stderr.write(`agentbox mcp: ${line}\n`),
    });
    process.exit(0);
  });

addMcpLibraryCommands(mcpCommand);
mcpCommand
  .addCommand(mcpLoginCommand)
  .addCommand(mcpTestCommand)
  .addCommand(mcpGrantCommand)
  .addCommand(mcpRevokeCommand)
  .addCommand(mcpGrantsCommand)
  .addCommand(mcpRequestsCommand)
  .addCommand(mcpSecretCommand)
  .addCommand(mcpSyncCommand);
