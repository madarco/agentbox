/**
 * `agentbox project` — multi-repo projects (docs/plans/multi-repo-plan.md §3.5).
 *
 * A folder of clones on this machine is one multi-repo project, kept on the hub
 * as a record with a generated id and linked to the folder by
 * `(machineId, folder)`. `link` registers it (the first use creates it), and
 * `config pull|push` moves its agentbox.yaml between the folder and the hub.
 * Without a hub nothing here runs: a container folder stays a plain folder
 * project, keyed by its path.
 */
import { getMachineId, getMachineLabel } from '@agentbox/config';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { confirm, isCancel, log } from '@agentbox/cli-kit';
import { PROJECT_CONFIG_MAX_BYTES } from '@agentbox/hub-api';
import { Command } from 'commander';
import { withHubClient } from '../control-plane/with-hub.js';
import type {
  HubApiClient,
  HubApiMultiRepoProject,
  HubApiProject,
} from '../control-plane/hub-api-client.js';
import { scanContainerFolder } from '../lib/container-folder.js';
import { unifiedLineDiff } from '../lib/line-diff.js';
import { renderTable } from '../lib/text-table.js';
import { workspaceHub } from '../lib/workspace-ref.js';

/** The project and the folder it is linked to on this machine, if any. */
interface Resolved {
  id: string;
  name: string;
  folder?: string;
}

function isUnder(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder.replace(/\/$/, '')}/`);
}

/**
 * The multi-repo project linked to `cwd` on this machine: the one whose folder
 * here is the longest segment prefix of it. Pure, so a test drives it.
 */
export function linkedProjectFor(
  projects: readonly HubApiProject[],
  cwd: string,
  machineId: string,
): Resolved | null {
  let best: Resolved | null = null;
  for (const p of projects) {
    if (p.kind !== 'multi-repo') continue;
    const folder = p.hosts?.[machineId]?.folder;
    if (!folder || !isUnder(cwd, folder)) continue;
    if (!best || folder.length > (best.folder?.length ?? 0)) {
      best = { id: p.id, name: p.name, folder };
    }
  }
  return best;
}

/** `--project <id|name>`, else the project linked to the cwd. Exits 2 with a hint when none. */
async function resolveProject(client: HubApiClient, ref: string | undefined): Promise<Resolved> {
  const projects = await client.listProjects();
  const me = getMachineId();
  if (ref) {
    const multi = projects.filter((p) => p.kind === 'multi-repo');
    const byId = multi.find((p) => p.id === ref);
    const byName = multi.filter((p) => p.name === ref);
    const hit = byId ?? (byName.length === 1 ? byName[0] : undefined);
    if (hit) {
      const folder = hit.hosts?.[me]?.folder;
      return { id: hit.id, name: hit.name, ...(folder ? { folder } : {}) };
    }
    if (projects.some((p) => p.id === ref || p.name === ref)) {
      log.error(
        `${ref} is a repo project: its agentbox.yaml is the one committed in its repo, not one kept on the hub.`,
      );
    } else if (byName.length > 1) {
      log.error(`more than one multi-repo project is called ${ref}; pass its id.`);
    } else {
      log.error(`no multi-repo project ${ref} on this hub (\`agentbox project list\`).`);
    }
    process.exit(2);
  }
  const linked = linkedProjectFor(projects, resolve(process.cwd()), me);
  if (linked) return linked;
  log.error(
    'this folder is not linked to a multi-repo project. Run `agentbox project link` in the folder of clones, or pass --project <id>.',
  );
  process.exit(2);
}

/** Link `dir` (a folder of clones) to its project on the hub, creating it the first time. */
async function linkFolder(
  client: HubApiClient,
  dir: string,
  name?: string,
): Promise<{ project: HubApiMultiRepoProject; created: boolean; folder: string }> {
  const scan = await scanContainerFolder(dir, { explicit: true });
  if (!scan) {
    log.error(
      `${resolve(dir)} is not a folder of clones: a multi-repo project is a folder that is not a repo itself and holds two or more clones, or whose agentbox.yaml lists repos:. A single repo is already a project.`,
    );
    process.exit(2);
  }
  for (const s of scan.skipped) log.warn(`left out ${s}`);
  if (scan.repos.length === 0) {
    log.error(`${scan.folder} has no clone with an origin remote to link.`);
    process.exit(2);
  }
  const res = await client.createMultiRepoProject({
    name: name ?? scan.name,
    repos: scan.repos,
    host: { machineId: getMachineId(), folder: scan.folder, label: getMachineLabel() },
  });
  return { ...res, folder: scan.folder };
}

const linkCommand = new Command('link')
  .description(
    'Link a folder of clones to its multi-repo project on the hub (created the first time)',
  )
  .argument('[folder]', 'the folder of clones (default: the current folder)')
  .option('--name <name>', 'name of a new project (default: the folder name)')
  .option('--json', 'print the project as JSON')
  .action(async (folder: string | undefined, opts: { name?: string; json?: boolean }) => {
    await withHubClient(workspaceHub(), async (client) => {
      const res = await linkFolder(client, folder ?? process.cwd(), opts.name);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        return;
      }
      const p = res.project;
      log.success(
        res.created
          ? `created ${p.name} (${p.id}) for ${res.folder}`
          : `${res.folder} is linked to ${p.name} (${p.id})`,
      );
      for (const r of p.repos) {
        process.stdout.write(`  ${r.path.padEnd(16)} ${r.url}${r.primary ? '  (primary)' : ''}\n`);
      }
    });
  });

const listCommand = new Command('list')
  .alias('ls')
  .description('List the projects on the hub')
  .option('--json', 'print as JSON')
  .action(async (opts: { json?: boolean }) => {
    await withHubClient(workspaceHub(), async (client) => {
      const projects = await client.listProjects();
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(projects, null, 2)}\n`);
        return;
      }
      if (projects.length === 0) {
        log.info('No projects.');
        return;
      }
      const me = getMachineId();
      renderTable(
        ['ID', 'NAME', 'KIND', 'REPOS', 'FOLDER HERE'],
        projects.map((p) => [
          p.id,
          p.name,
          p.kind ?? 'repo',
          p.kind === 'multi-repo' ? String(p.repos?.length ?? 0) : (p.repo ?? ''),
          p.hosts?.[me]?.folder ?? '',
        ]),
      );
    });
  });

const configPullCommand = new Command('pull')
  .description("Download a multi-repo project's agentbox.yaml from the hub")
  .option('-p, --project <ref>', 'project id or name (default: the one linked to the cwd)')
  .option(
    '--out <file>',
    "where to write it, '-' for stdout (default: agentbox.yaml in the project's folder)",
  )
  .option('-y, --yes', 'overwrite a different local file without the diff and the confirmation')
  .action(async (opts: { project?: string; out?: string; yes?: boolean }) => {
    await withHubClient(workspaceHub(), async (client) => {
      const proj = await resolveProject(client, opts.project);
      const { config } = await client.getProjectConfig(proj.id);
      if (config === null) {
        log.error(
          `${proj.name} has no agentbox.yaml on the hub. Store one with \`agentbox project config push\`.`,
        );
        process.exit(1);
      }
      if (opts.out === '-') {
        process.stdout.write(config);
        return;
      }
      const out = opts.out ?? (proj.folder ? join(proj.folder, 'agentbox.yaml') : null);
      if (out === null) {
        log.error(
          `${proj.name} has no folder on ${getMachineLabel()}; pass --out <file> (or --out - for stdout).`,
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
          unifiedLineDiff(local, config, { from: target, to: `hub:${proj.name}/agentbox.yaml` }),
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
  .description("Store a file as a multi-repo project's agentbox.yaml on the hub")
  .argument('[file]', "the file to send (default: agentbox.yaml in the project's folder)")
  .option(
    '-p, --project <ref>',
    'project id or name (default: the one linked to the cwd, linked now if it is not yet)',
  )
  .option('-y, --yes', 'skip the diff and the confirmation')
  .action(async (file: string | undefined, opts: { project?: string; yes?: boolean }) => {
    await withHubClient(workspaceHub(), async (client) => {
      let proj: Resolved;
      if (opts.project) {
        proj = await resolveProject(client, opts.project);
      } else {
        const linked = linkedProjectFor(
          await client.listProjects(),
          resolve(process.cwd()),
          getMachineId(),
        );
        // First use from a folder of clones: link it, so the file has a project to land on.
        if (linked) {
          proj = linked;
        } else {
          const res = await linkFolder(client, process.cwd());
          if (res.created) log.info(`created ${res.project.name} (${res.project.id})`);
          proj = { id: res.project.id, name: res.project.name, folder: res.folder };
        }
      }
      const path = file ?? (proj.folder ? join(proj.folder, 'agentbox.yaml') : null);
      if (!path) {
        log.error(`${proj.name} has no folder on ${getMachineLabel()}; name the file to push.`);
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
      if (Buffer.byteLength(text, 'utf8') > PROJECT_CONFIG_MAX_BYTES) {
        log.error(
          `${resolve(path)} is over ${String(PROJECT_CONFIG_MAX_BYTES / 1024)} KiB, the most the hub stores.`,
        );
        process.exit(2);
      }
      const current = (await client.getProjectConfig(proj.id)).config ?? '';
      if (current === text) {
        log.info(`${proj.name}: the hub already has this agentbox.yaml.`);
        return;
      }
      if (!opts.yes) {
        process.stdout.write(
          unifiedLineDiff(current, text, { from: `hub:${proj.name}/agentbox.yaml`, to: path }),
        );
        const answer = await confirm({
          message: `Store this as ${proj.name}'s agentbox.yaml on the hub?`,
          initialValue: false,
        });
        if (isCancel(answer) || !answer) {
          log.info('cancelled.');
          return;
        }
      }
      const res = await client.putProjectConfig(proj.id, text);
      for (const w of res.warnings) log.warn(w);
      if (res.repos) log.info(`its repos: now ${res.repos.map((r) => r.path).join(', ')}`);
      log.success(
        res.config === null
          ? `cleared ${proj.name}'s agentbox.yaml`
          : `stored ${proj.name}'s agentbox.yaml`,
      );
    });
  });

const configCommand = new Command('config')
  .description(
    "A multi-repo project's agentbox.yaml kept on the hub (sets up boxes created from the web UI or the tray)",
  )
  .addCommand(configPullCommand)
  .addCommand(configPushCommand);

export const projectCommand = new Command('project')
  .description('Multi-repo projects: a folder of clones kept on the hub as one project')
  .addCommand(linkCommand)
  .addCommand(listCommand)
  .addCommand(configCommand);
