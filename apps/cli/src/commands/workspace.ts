/**
 * `agentbox workspace` — register and inspect workspaces: one or more projects
 * grouped together, owning a task list and its manager sessions.
 *
 * A thin client over the hub's `/api/v1/workspaces`, except the folder SCAN,
 * which runs here: the folders are on this machine, and the hub may be a control
 * box that has none of them. Every call goes to `workspaceHub()` — the
 * configured hub, which is where the store lives.
 */
import { machineKeyIn, thisMachine } from '@agentbox/config';
import { workspaceRootOn } from '@agentbox/relay';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { confirm, isCancel, log } from '@agentbox/cli-kit';
import { WORKSPACE_CONFIG_MAX_BYTES } from '@agentbox/hub-api';
import { Command } from 'commander';
import { withHubClient } from '../control-plane/with-hub.js';
import { scanWorkspace } from '../lib/workspace-scan.js';
import { reportCheckouts } from '../lib/checkouts-report.js';
import { resolveWorkspace, workspaceHub, WorkspaceRefError } from '../lib/workspace-ref.js';
import type { HubApiClient, HubApiWorkspace } from '../control-plane/hub-api-client.js';
import { renderTable } from '../lib/text-table.js';
import { unifiedLineDiff } from '../lib/line-diff.js';

interface GlobalOpts {
  json?: boolean;
}

/** Resolve a ref, printing the actionable message and exiting 2 when it fails. */
async function mustResolve(client: HubApiClient, ref?: string): Promise<HubApiWorkspace> {
  try {
    return await resolveWorkspace(client, ref);
  } catch (err) {
    if (err instanceof WorkspaceRefError) {
      log.error(err.message);
      process.exit(2);
    }
    throw err;
  }
}

function printWorkspace(ws: HubApiWorkspace): void {
  const me = thisMachine();
  const here = workspaceRootOn(ws, me);
  log.info(`${ws.name}  (${ws.id})`);
  process.stdout.write(`  root      ${here ?? '(no folder on this machine)'}\n`);
  process.stdout.write(`  projects  ${String(ws.projects.length)}\n`);
  const mine = machineKeyIn(ws.hosts, me);
  const elsewhere = Object.entries(ws.hosts).filter(([key]) => key !== mine);
  for (const [key, m] of elsewhere) {
    process.stdout.write(`  on ${m.label ?? key}  ${m.root}\n`);
  }
  if (ws.taskCounts) {
    process.stdout.write(
      `  tasks     ${String(ws.taskCounts.open)} open, ${String(ws.taskCounts.done)} done\n`,
    );
  }
  if (ws.managers) {
    process.stdout.write(
      `  managers  ${String(ws.managers.running)} running, ${String(ws.managers.total)} total\n`,
    );
  }
}

const addCommand = new Command('add')
  .description('Register a folder as a workspace and discover the projects in it')
  .argument('[path]', 'folder to register (default: the current directory)')
  .option('--name <name>', 'display name (default: the folder basename)')
  .option('-j, --json', 'print the workspace as JSON')
  .action(async (path: string | undefined, opts: GlobalOpts & { name?: string }) => {
    await withHubClient(workspaceHub(), async (client) => {
      // The scan runs HERE: the hub records the folders under this machine's
      // hostname and never looks for them on its own disk.
      const scan = await scanWorkspace(resolve(path ?? process.cwd()));
      const ws = await client.addWorkspace({
        ...scan,
        ...(opts.name ? { name: opts.name } : {}),
      });
      // The same folders, as this machine's checkouts (realpath'd, and its
      // vanished rows pruned). Bookkeeping: never fail the add over it.
      await reportCheckouts(
        client,
        scan.projects.map((p) => p.path),
      ).catch(() => {});
      if (opts.json) {
        process.stdout.write(JSON.stringify(ws, null, 2) + '\n');
        return;
      }
      printWorkspace(ws);
      if (scan.projects.length === 0) {
        log.warn('no projects found in this folder (looked for .git or agentbox.yaml, depth 1)');
      }
    });
  });

const listCommand = new Command('list')
  .alias('ls')
  .description('List registered workspaces')
  .option('-j, --json', 'print the listing as JSON')
  .action(async (opts: GlobalOpts) => {
    await withHubClient(workspaceHub(), async (client) => {
      const workspaces = await client.listWorkspaces();
      if (opts.json) {
        process.stdout.write(JSON.stringify(workspaces, null, 2) + '\n');
        return;
      }
      if (workspaces.length === 0) {
        log.info('no workspaces yet. Register one with `agentbox workspace add <path>`.');
        return;
      }
      renderTable(
        ['id', 'name', 'projects', 'tasks', 'managers', 'root'],
        workspaces.map((w) => [
          w.id,
          w.name,
          String(w.projects.length),
          w.taskCounts
            ? `${String(w.taskCounts.open)}/${String(w.taskCounts.open + w.taskCounts.done)}`
            : '-',
          w.managers ? `${String(w.managers.running)}/${String(w.managers.total)}` : '-',
          workspaceRootOn(w, thisMachine()) ?? '-',
        ]),
      );
    });
  });

const showCommand = new Command('show')
  .description('Show one workspace')
  .argument('[workspace]', 'workspace id or path (default: the one containing the cwd)')
  .option('-j, --json', 'print the workspace as JSON')
  .action(async (ref: string | undefined, opts: GlobalOpts) => {
    await withHubClient(workspaceHub(), async (client) => {
      const ws = await mustResolve(client, ref);
      if (opts.json) {
        process.stdout.write(JSON.stringify(ws, null, 2) + '\n');
        return;
      }
      printWorkspace(ws);
    });
  });

const rescanCommand = new Command('rescan')
  .description('Re-discover the projects in a workspace folder')
  .argument('[workspace]', 'workspace id or path (default: the one containing the cwd)')
  .action(async (ref: string | undefined) => {
    await withHubClient(workspaceHub(), async (client) => {
      const ws = await mustResolve(client, ref);
      const me = thisMachine();
      const root = workspaceRootOn(ws, me);
      if (!root) {
        log.error(
          `${ws.name} has no folder on ${me.label}; rescan it from the machine that has one.`,
        );
        process.exit(2);
      }
      // A rescan IS an add of the same folder, aimed at this record.
      const scan = await scanWorkspace(root);
      printWorkspace(await client.addWorkspace({ ...scan, id: ws.id }));
      await reportCheckouts(
        client,
        scan.projects.map((p) => p.path),
      ).catch(() => {});
    });
  });

const renameCommand = new Command('rename')
  .description('Rename a workspace')
  .argument('<name>', 'new display name')
  .option('-w, --workspace <ref>', 'workspace id or path (default: the one containing the cwd)')
  .action(async (name: string, opts: { workspace?: string }) => {
    await withHubClient(workspaceHub(), async (client) => {
      const ws = await mustResolve(client, opts.workspace);
      printWorkspace(await client.renameWorkspace(ws.id, name));
    });
  });

const removeCommand = new Command('remove')
  .alias('rm')
  .description('Unregister a workspace (the folder and its boxes are untouched)')
  .argument('[workspace]', 'workspace id or path (default: the one containing the cwd)')
  .option('-y, --yes', 'skip the confirmation')
  .option('--force', 'remove it even while one of its managers reads as running')
  .action(async (ref: string | undefined, opts: { yes?: boolean; force?: boolean }) => {
    await withHubClient(workspaceHub(), async (client) => {
      const ws = await mustResolve(client, ref);
      if (!opts.yes) {
        const open = ws.taskCounts?.open ?? 0;
        const answer = await confirm({
          message: `Unregister ${ws.name}${open > 0 ? ` and drop its ${String(open)} open task(s)` : ''}?`,
          initialValue: false,
        });
        if (isCancel(answer) || !answer) {
          log.info('cancelled.');
          return;
        }
      }
      await client.removeWorkspace(ws.id, { force: Boolean(opts.force) });
      log.success(`unregistered ${ws.name}`);
    });
  });

/** `<workspace folder on this machine>/agentbox.yaml`, or null when this machine has none. */
function defaultConfigPath(ws: HubApiWorkspace): string | null {
  const root = workspaceRootOn(ws, thisMachine());
  return root ? join(root, 'agentbox.yaml') : null;
}

const configPullCommand = new Command('pull')
  .description("Download the workspace's agentbox.yaml from the hub")
  .option('-w, --workspace <ref>', 'workspace id or path (default: the one containing the cwd)')
  .option(
    '--out <file>',
    "where to write it, '-' for stdout (default: agentbox.yaml in the workspace folder)",
  )
  .option('-y, --yes', 'overwrite a different local file without the diff and the confirmation')
  .action(async (opts: { workspace?: string; out?: string; yes?: boolean }) => {
    await withHubClient(workspaceHub(), async (client) => {
      const ws = await mustResolve(client, opts.workspace);
      const { config } = await client.getWorkspaceConfig(ws.id);
      if (config === null) {
        log.error(
          `${ws.name} has no agentbox.yaml on the hub. Store one with \`agentbox workspace config push\`.`,
        );
        process.exit(1);
      }
      if (opts.out === '-') {
        process.stdout.write(config);
        return;
      }
      const out = opts.out ?? defaultConfigPath(ws);
      if (out === null) {
        log.error(
          `${ws.name} has no folder on ${thisMachine().label}; pass --out <file> (or --out - for stdout).`,
        );
        process.exit(2);
      }
      const target = resolve(out);
      const local = await readFile(target, 'utf8').catch(() => null);
      if (local === config) {
        log.info(`${target} already matches the hub.`);
        return;
      }
      if (local !== null && !opts.yes) {
        process.stdout.write(
          unifiedLineDiff(local, config, { from: target, to: `hub:${ws.name}/agentbox.yaml` }),
        );
        const answer = await confirm({
          message: `Overwrite ${target} with the hub's copy?`,
          initialValue: false,
        });
        if (isCancel(answer) || !answer) {
          log.info('cancelled.');
          return;
        }
      }
      await writeFile(target, config, 'utf8');
      log.success(`wrote ${target}`);
    });
  });

const configPushCommand = new Command('push')
  .description("Store a file as the workspace's agentbox.yaml on the hub")
  .argument('[file]', 'the file to send (default: agentbox.yaml in the workspace folder)')
  .option('-w, --workspace <ref>', 'workspace id or path (default: the one containing the cwd)')
  .option('-y, --yes', 'skip the diff and the confirmation')
  .action(async (file: string | undefined, opts: { workspace?: string; yes?: boolean }) => {
    await withHubClient(workspaceHub(), async (client) => {
      const ws = await mustResolve(client, opts.workspace);
      const path = file ?? defaultConfigPath(ws);
      if (!path) {
        log.error(`${ws.name} has no folder on ${thisMachine().label}; name the file to push.`);
        process.exit(2);
      }
      let text: string;
      try {
        text = await readFile(resolve(path), 'utf8');
      } catch (err) {
        log.error(
          `cannot read ${resolve(path)}: ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(2);
      }
      // The hub refuses it anyway; checked here so the diff never runs on a huge file.
      if (Buffer.byteLength(text, 'utf8') > WORKSPACE_CONFIG_MAX_BYTES) {
        log.error(
          `${resolve(path)} is over ${String(WORKSPACE_CONFIG_MAX_BYTES / 1024)} KiB, the most the hub stores.`,
        );
        process.exit(2);
      }
      const current = (await client.getWorkspaceConfig(ws.id)).config ?? '';
      if (current === text) {
        log.info(`${ws.name}: the hub already has this agentbox.yaml.`);
        return;
      }
      if (!opts.yes) {
        process.stdout.write(
          unifiedLineDiff(current, text, { from: `hub:${ws.name}/agentbox.yaml`, to: path }),
        );
        const answer = await confirm({
          message: `Store this as ${ws.name}'s agentbox.yaml on the hub?`,
          initialValue: false,
        });
        if (isCancel(answer) || !answer) {
          log.info('cancelled.');
          return;
        }
      }
      const res = await client.putWorkspaceConfig(ws.id, text);
      for (const w of res.warnings) log.warn(w);
      log.success(
        res.config === null
          ? `cleared ${ws.name}'s agentbox.yaml`
          : `stored ${ws.name}'s agentbox.yaml`,
      );
    });
  });

const configCommand = new Command('config')
  .description(
    "The workspace's agentbox.yaml kept on the hub (sets up boxes created from the web UI or the tray)",
  )
  .addCommand(configPullCommand)
  .addCommand(configPushCommand);

export const workspaceCommand = new Command('workspace')
  .alias('ws')
  .description('Workspaces: a folder grouping projects, with its own task list and manager')
  .addCommand(addCommand)
  .addCommand(listCommand)
  .addCommand(showCommand)
  .addCommand(rescanCommand)
  .addCommand(renameCommand)
  .addCommand(removeCommand)
  .addCommand(configCommand);
