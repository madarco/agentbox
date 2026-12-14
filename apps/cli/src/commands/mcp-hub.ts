/**
 * `agentbox mcp login <name>` and `agentbox mcp test <name>`: a `hub`-placement
 * MCP server's hub login and its live check (docs/mcp-servers-plan.md, Phase
 * 2), both through `/api/v1` only. The token stays on the hub: this command
 * only opens the authorization URL on this PC and waits for the hub to say
 * the login landed.
 */
import { createInterface } from 'node:readline/promises';
import { Command } from 'commander';
import type { McpServerDef } from '@agentbox/core';
import { withHubClient } from '../control-plane/with-hub.js';
import { testPcServer } from './mcp-pc.js';
import { openInBrowser } from '../control-plane/ensure-repo-installed.js';
import type { HubApiClient } from '../control-plane/hub-api-client.js';
import { mcpServerProblems } from './mcp-library.js';

const POLL_MS = 2_000;

interface HubOpts {
  url?: string;
  local?: boolean;
}

function hubOpts(opts: HubOpts): { url?: string; preferLocal?: boolean } {
  return { ...(opts.url ? { url: opts.url } : {}), ...(opts.local ? { preferLocal: true } : {}) };
}

/** Wait for the hub to finish the login (its callback route), or for a pasted callback URL. */
async function waitForLogin(
  client: HubApiClient,
  name: string,
  state: string,
  deadline: number,
  paste: boolean,
): Promise<void> {
  let pasted: Promise<string> | null = null;
  let rl: ReturnType<typeof createInterface> | null = null;
  if (paste) {
    rl = createInterface({ input: process.stdin, output: process.stderr });
    pasted = rl.question(
      'Waiting for the browser. If it ends on a page that did not load, paste its URL here: ',
    );
  }
  try {
    let pastedUrl: string | null = null;
    void pasted?.then((u) => {
      pastedUrl = u.trim();
    });
    for (;;) {
      if (pastedUrl) {
        await client.mcp((api) =>
          api.oauthFinish({ params: { name }, body: { callbackUrl: pastedUrl! } }),
        );
        return;
      }
      const flow = await client.mcp((api) => api.oauthFlow({ state }));
      if (flow.status === 'connected') return;
      if (flow.status === 'failed') throw new Error(flow.error ?? 'the login failed');
      if (flow.status === 'expired' || Date.now() > deadline) {
        throw new Error('the login expired: run `agentbox mcp login` again');
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  } finally {
    rl?.close();
  }
}

export const mcpLoginCommand = new Command('login')
  .description(
    'Log the hub in to a hub-placement MCP server (OAuth). The token stays on the hub; boxes call the server through it.',
  )
  .argument('<name>', 'the server, as the hub library names it')
  .option('--url <url>', 'the hub to use (default: the configured control box, else this PC)')
  .option('--local', "use this machine's hub instead of a configured control box")
  .option('--no-open', 'print the authorization URL instead of opening it')
  .action(async (name: string, opts: HubOpts & { open?: boolean }) => {
    const ok = await withHubClient(hubOpts(opts), async (client) => {
      const start = await client.mcp((api) => api.oauthStart({ name }));
      process.stdout.write(
        `\nAuthorize the hub for MCP server ${name}:\n\n  ${start.authorizeUrl}\n\n`,
      );
      process.stdout.write(`The browser returns to ${start.redirectUri}\n`);
      if (opts.open !== false) openInBrowser(start.authorizeUrl);
      await waitForLogin(
        client,
        name,
        start.state,
        Date.parse(start.expiresAt),
        process.stdin.isTTY === true,
      );
      const test = await client.mcp((api) => api.test({ name }));
      process.stdout.write(
        test.ok
          ? `Connected: ${name} (${String(test.toolCount ?? 0)} tools)\n`
          : `Logged in, but the test failed: ${test.error ?? 'unknown error'}\n`,
      );
      return test.ok;
    });
    process.exit(ok ? 0 : 1);
  });

export const mcpTestCommand = new Command('test')
  .description(
    'Check a library MCP server: a hub server is started from the hub (initialize, list its tools); a pc server is started on this PC, grant check included; a box server has its definition checked (keys set, a command the box image has)',
  )
  .argument('<name>', 'the server, as the hub library names it')
  .option('--url <url>', 'the hub to use (default: the configured control box, else this PC)')
  .option('--local', "use this machine's hub instead of a configured control box")
  .option('--json', 'print the result as JSON')
  .action(async (name: string, opts: HubOpts & { json?: boolean }) => {
    const ok = await withHubClient(hubOpts(opts), async (client) => {
      // A box-placement server runs in a box, never on the hub: check its
      // definition instead (keys set, a command the box image has).
      const rec = await client.getMcpServer(name);
      if (rec.def.placement === 'box') {
        const problems = mcpServerProblems(rec);
        if (opts.json) {
          process.stdout.write(
            `${JSON.stringify({ ok: problems.length === 0, name, problems }, null, 2)}\n`,
          );
        } else if (problems.length === 0) {
          process.stdout.write(
            `ok: ${name} (box placement; start it in a box with \`agentbox-ctl mcp test ${name}\`)\n`,
          );
        } else {
          for (const p of problems) process.stdout.write(`${name}: ${p}\n`);
        }
        return problems.length === 0;
      }
      // A pc server runs on a PC, not on the hub: test it here, as a box would
      // reach it on this machine.
      if (rec.def.placement === 'pc') return testPcServer(name, rec.def as McpServerDef);
      const r = await client.mcp((api) => api.test({ name }));
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
        return r.ok;
      }
      if (r.ok) {
        const info = r.serverInfo as { name?: unknown; version?: unknown } | undefined;
        const label =
          typeof info?.name === 'string'
            ? `${info.name}${typeof info.version === 'string' ? ` ${info.version}` : ''}`
            : name;
        process.stdout.write(
          `ok: ${label}, protocol ${r.protocolVersion ?? '?'}, ${String(r.toolCount ?? 0)} tools\n`,
        );
        return true;
      }
      process.stdout.write(`failed: ${r.error ?? 'unknown error'}\n`);
      if (r.needsAuth === 'login' || r.needsAuth === 'expired') {
        process.stdout.write(`Run: agentbox mcp login ${name}\n`);
      } else if (r.needsAuth === 'missing') {
        process.stdout.write('Set the missing secret in the hub (Settings > MCP servers).\n');
      }
      return false;
    });
    process.exit(ok ? 0 : 1);
  });
