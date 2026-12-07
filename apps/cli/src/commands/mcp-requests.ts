/**
 * `agentbox mcp requests` and `agentbox mcp secret` (docs/mcp-servers-plan.md,
 * Phase 4): the MCP servers projects asked for at create time, answered here,
 * on the hub's approvals page or in the tray, and the keys an approved server
 * still needs. Through `/api/v1` only.
 */
import { readFileSync } from 'node:fs';
import { Command, InvalidArgumentError } from 'commander';
import { isCancel, password } from '@clack/prompts';
import { MCP_SECRET_KEY_RE, printableMcpText } from '@agentbox/core';
import type { McpRequestView } from '@agentbox/hub-api';
import { withHubClient } from '../control-plane/with-hub.js';
import type { HubApiClient } from '../control-plane/hub-api-client.js';
import { workspaceHub } from '../lib/workspace-ref.js';
import { MCP_NAME_RE } from '../lib/mcp/selection.js';
import { missingKeysText } from '../lib/mcp/requests-gate.js';

const STATES = ['pending', 'approved', 'declined', 'all'] as const;
type StateFilter = (typeof STATES)[number];

function row(v: McpRequestView): string {
  return rowText(v).split('\n').map(printableMcpText).join('\n');
}

function rowText(v: McpRequestView): string {
  const project = v.projectLabel ? `${v.projectLabel} (${v.project})` : v.project;
  const flags = [v.changed ? 'changed' : '', v.conflict ? `conflict: ${v.conflict}` : '']
    .filter(Boolean)
    .join('; ');
  return `${v.id}  ${v.state.padEnd(8)}  ${project}\n    ${v.summary}  [${v.origin}]${flags ? `\n    ${flags}` : ''}`;
}

/** One pending request, by id or by server name (refused when two projects ask for that name). */
async function findPending(
  client: HubApiClient,
  ref: string,
  project?: string,
): Promise<McpRequestView> {
  const pending = await client.listMcpRequests({
    state: 'pending',
    ...(project ? { project } : {}),
  });
  const byId = pending.find((r) => r.id === ref);
  if (byId) return byId;
  const byName = pending.filter((r) => r.name === ref);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    throw new Error(
      `${String(byName.length)} projects request '${ref}': name one with --project, or use the id (${byName.map((r) => r.id).join(', ')})`,
    );
  }
  throw new Error(`no pending MCP request '${ref}' (\`agentbox mcp requests\` lists them)`);
}

function answerCommand(name: 'approve' | 'decline'): Command {
  const cmd = new Command(name)
    .argument('<request>', 'the request id, or the server name')
    .option('--project <repoKey>', 'the project, when several request the same name')
    .description(
      name === 'approve'
        ? "Approve a request: store the server in the hub library and bind it to the project's boxes"
        : 'Decline a request; it is not asked again until it changes',
    );
  if (name === 'decline') {
    cmd.option('--not-now', 'leave it pending, to be asked again at the next create');
  }
  return cmd.action(async (ref: string, opts: { project?: string; notNow?: boolean }) => {
    await withHubClient(workspaceHub(), async (client) => {
      const v = await findPending(client, ref, opts.project);
      const res = await client.answerMcpRequest(v.id, {
        approve: name === 'approve',
        ...(opts.notNow ? { remember: false } : {}),
      });
      if (name === 'decline') {
        process.stdout.write(
          `${v.name}: ${opts.notNow ? 'left pending' : 'declined for ' + v.project}\n`,
        );
        return;
      }
      process.stdout.write(`${v.name}: bound to ${v.project}${missingKeysText(v.name, res)}\n`);
    });
  });
}

export const mcpRequestsCommand = new Command('requests')
  .enablePositionalOptions()
  .description('MCP servers projects asked for (agentbox.yaml mcp:, .mcp.json) and their answers')
  .option('--state <state>', `${STATES.join(' | ')} (default pending)`, (v: string) => {
    if (!(STATES as readonly string[]).includes(v)) {
      throw new InvalidArgumentError(STATES.join(' | '));
    }
    return v as StateFilter;
  })
  .option('--project <repoKey>', 'only this project (github.com/owner/repo)')
  .option('--json', 'print JSON')
  .action(async (opts: { state?: StateFilter; project?: string; json?: boolean }) => {
    await withHubClient(workspaceHub(), async (client) => {
      const list = await client.listMcpRequests({
        ...(opts.state ? { state: opts.state } : {}),
        ...(opts.project ? { project: opts.project } : {}),
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(list, null, 2)}\n`);
        return;
      }
      if (list.length === 0) {
        process.stdout.write(
          opts.state && opts.state !== 'pending'
            ? 'No MCP requests.\n'
            : 'No MCP requests waiting.\n',
        );
        return;
      }
      process.stdout.write(`${list.map(row).join('\n')}\n`);
      if (list.some((r) => r.state === 'pending')) {
        process.stdout.write(
          '\nAnswer with `agentbox mcp requests approve <name|id>` or `... decline <name|id>`.\n',
        );
      }
    });
  })
  .addCommand(answerCommand('approve'))
  .addCommand(answerCommand('decline'));

export const mcpSecretCommand = new Command('secret')
  .argument('<name>', 'the library server')
  .argument('<key>', 'the secret key it reads (an env var or a header name)')
  .option('--stdin', 'read the value from stdin instead of a hidden prompt')
  .option('--remove', 'remove the stored value')
  .description("Set one of an MCP server's secret values in the hub library (write-only)")
  .action(async (name: string, key: string, opts: { stdin?: boolean; remove?: boolean }) => {
    if (!MCP_NAME_RE.test(name)) throw new InvalidArgumentError(`'${name}' is not a server name`);
    if (!MCP_SECRET_KEY_RE.test(key)) throw new InvalidArgumentError(`'${key}' is not a key name`);
    let value: string | null = null;
    if (!opts.remove) {
      if (opts.stdin) {
        value = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
      } else {
        if (!process.stdin.isTTY) {
          throw new InvalidArgumentError('no terminal to ask on: pass --stdin');
        }
        const typed = await password({ message: `${name} ${key}` });
        if (isCancel(typed)) return;
        value = typed;
      }
      if (!value) throw new InvalidArgumentError('the value is empty');
    }
    await withHubClient(workspaceHub(), async (client) => {
      const res = await client.setMcpSecrets(name, { [key]: value });
      const missing = res.secrets.filter((s) => !s.set).map((s) => s.key);
      process.stdout.write(
        `${name}: ${key} ${value === null ? 'removed' : 'set'}${missing.length > 0 ? `; still missing ${missing.join(', ')}` : ''}\n`,
      );
    });
  });
