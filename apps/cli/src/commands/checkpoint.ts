import { confirm, log } from '@agentbox/cli-kit';
import { Command } from 'commander';
import {
  defaultCheckpointConfigKey,
  findProjectRoot,
  setConfigValue,
  unsetConfigValue,
  type ProviderKind,
} from '@agentbox/config';
import { resolveBoxOrExit } from '../box-ref.js';
import type {
  HubApiCheckpointCreate,
  HubApiCheckpointItem,
  HubApiCheckpointListing,
  HubApiCheckpointRemove,
  HubApiClient,
} from '../control-plane/hub-api-client.js';
import { boxOwningHubIsLocal } from '@agentbox/core';
import { withHubClient, withHubTargetQuiet, withOwningHub } from '../control-plane/with-hub.js';
import { projectRepoRef } from '../control-plane/project-subdir.js';
import { handleLifecycleError } from './_errors.js';
import {
  deployedHubApiTarget,
  listProviderDescriptors,
  resolveProviderDescriptor,
} from '@agentbox/sandbox-core';

/**
 * `agentbox checkpoint` — capture and manage the warm box states new boxes start
 * from. `create` / `ls` / `rm` run through the hub's public `/api/v1`
 * (`POST /boxes/:id/checkpoint`, `GET|DELETE /checkpoints`); `set-default` stays a
 * local project-config write (there is no `/api/v1/config` surface) but validates
 * the ref against the hub's listing so it agrees with `ls`/`rm`.
 *
 * WHICH HUB: `create` is box-scoped, so it uses `withOwningHub` (docker/
 * remote-docker → local hub, cloud → the configured hub). `ls` / `rm` /
 * `set-default` are project-scoped and read TWO stores: the LOCAL hub's, keyed by
 * this project's absolute path (docker, and cloud boxes built here), and, when a
 * distinct remote control box is configured, that hub's checkpoints of the boxes
 * its worker built from this project's REPO (+ folder in it), keyed by the repo
 * because the worker builds from throwaway clones (docs/hub-checkpoints-plan.md).
 * Every row says where it lives; `rm` / `set-default` refuse a name found in both
 * without `--local` / `--remote`. A checkpoint on the hub gets a HUB default (per
 * repo + provider), not a project-config pointer.
 */

/**
 * Providers `set-default --provider` accepts: every runtime provider — built-in
 * or registered plugin — that supports checkpoints at all. Read from the
 * descriptor rather than a hardcoded list, so a community provider with a
 * `checkpoint` capability can carry a project default like any built-in.
 */
function checkpointProviders(): string[] {
  return listProviderDescriptors()
    .filter((d) => d.capabilities.checkpoints)
    .map((d) => d.name);
}

/** Whether capturing a checkpoint stops and reboots the box (vercel, daytona). */
function checkpointReboots(name: string): boolean {
  return resolveProviderDescriptor(name)?.capabilities.checkpointReboots ?? false;
}

interface CreateOpts {
  name?: string;
  merged?: boolean;
  setDefault?: boolean;
  replace?: boolean;
  yes?: boolean;
}

const createSub = new Command('create')
  .description('Capture a box state as a project checkpoint (<box-name>-<n>)')
  .argument(
    '[box]',
    'box ref: project index, id, id prefix, name, or container (default: the only box in this project)',
  )
  .option('--name <name>', 'checkpoint name (default: <box-name>-<next>)')
  .option('--merged', 'flatten lower+upper into one tree instead of a layered delta')
  .option('--set-default', 'mark this checkpoint as the project default for new boxes')
  .option(
    '--replace',
    "if a checkpoint with the same name exists, rm it first (idempotent recapture; safe to retry when the previous run's stdout was lost)",
  )
  .option('-y, --yes', 'skip the vercel/daytona "box will reboot" confirmation prompt')
  .action(async (idOrName: string | undefined, opts: CreateOpts) => {
    try {
      const box = await resolveBoxOrExit(idOrName);
      const providerName = box.provider ?? 'docker';

      if (opts.merged && providerName !== 'docker') {
        log.warn('--merged is Docker-only (cloud snapshots are always flattened); ignoring');
      }

      // The vercel/daytona snapshot stops + reboots the box (the live agent process
      // doesn't survive). Confirm here on the laptop before yanking it — a TTY
      // interaction that must stay client-side; -y skips it.
      if (checkpointReboots(providerName) && !opts.yes && process.stdin.isTTY) {
        const ok = await confirm({
          message: `Create checkpoint? The ${providerName} box will stop and reboot.`,
          initialValue: false,
        });
        if (!ok) {
          log.info('cancelled');
          return;
        }
      }
      if (providerName !== 'docker') {
        log.info(`capturing ${providerName} snapshot (this may take a few minutes)`);
      }

      let created: HubApiCheckpointCreate | undefined;
      const r = await withOwningHub(box, async (client) => {
        const info = await client.createCheckpoint(box.id, {
          name: opts.name,
          merged: opts.merged === true,
          setDefault: opts.setDefault === true,
          replace: opts.replace === true,
        });
        created = info;
        log.success(
          `checkpoint ${info.name} (${info.kind})` +
            (info.dir ? ` -> ${info.dir}` : ` (${info.provider} snapshot)`) +
            (info.repo
              ? ` for ${info.repo}${info.subdir ? ` (${info.subdir})` : ''} on the hub`
              : '') +
            (info.setDefaultKey ? '  [project default]' : '') +
            (info.defaultStore === 'hub' ? "  [the hub's default for this repo]" : ''),
        );
        if (!info.setDefaultKey && info.defaultStore !== 'hub') {
          const hint =
            providerName === 'docker'
              ? `agentbox checkpoint set-default ${info.name}`
              : `agentbox checkpoint set-default --provider ${providerName} ${info.name}`;
          log.info(`make it the default for new boxes: ${hint}`);
        }
      });
      if (r === 'not-found') {
        log.error(`box ${box.name} was not found on any hub AgentBox knows.`);
        process.exit(2);
      }
      // `--set-default` wrote the default-checkpoint config on the HUB's host. When
      // the owning hub is REMOTE (a cloud box on a control box), mirror the pin into
      // THIS machine's project config too — otherwise a later local `agentbox
      // create` here resolves the stale default (the removed inline cloud path wrote
      // it locally; standalone `set-default` still does). Skipped for a local-owned
      // box (docker/remote-docker), whose hub IS this machine so the write already
      // landed here. Idempotent + best-effort.
      // A hub default (a worker-built box) is not mirrored: the hub holds it and
      // clears it on `rm`; a copy here would outrank it and dangle.
      if (r === 'ok' && created?.setDefaultKey && !boxOwningHubIsLocal(box)) {
        const projectRoot = box.projectRoot ?? (await findProjectRoot(box.workspacePath)).root;
        await setConfigValue('project', created.setDefaultKey, created.ref, projectRoot).catch(
          () => {},
        );
      }
    } catch (err) {
      handleLifecycleError(err);
    }
  });

/** One checkpoint row, marked ` *default` when the server resolved it as the default. */
function itemRow(c: HubApiCheckpointItem, where?: string): string {
  const label = c.provider === 'docker' ? `docker (${c.kind})` : `${c.provider} (${c.kind})`;
  const flag = c.isDefault ? ' *default' : '';
  return `${c.name}  ${label}  from ${c.sourceBoxName}  ${c.createdAt}${flag}${where ? `  [${where}]` : ''}`;
}

/**
 * The hub that owns this project's cloud boxes, when it is NOT the local hub (a
 * remote control box), and the repo + folder it keys their checkpoints by
 * (docs/hub-checkpoints-plan.md). Null when there is no distinct remote hub or
 * the project has no origin: then the local hub is the only store.
 */
interface RepoHub {
  target: { url: string; apiKey: string };
  host: string;
  repo: string;
  subdir?: string;
}
/**
 * Whether checkpoints are looked up by repo on the hub at `remoteUrl`. Always
 * when it is not this machine's hub. On a deployed control box the two are the
 * same process, but its cloud checkpoints are keyed by repo, never by the
 * checkout's path, so a project still needs the repo lookup; without one
 * (`ls -g`) it would list the same hub twice.
 */
export function usesRepoHub(
  localUrl: string | undefined,
  remoteUrl: string,
  projectRoot: string | undefined,
  deployedHub: boolean,
): boolean {
  if (localUrl !== remoteUrl) return true;
  return deployedHub && projectRoot !== undefined;
}

async function resolveRepoHub(projectRoot: string | undefined): Promise<RepoHub | null> {
  const { resolveHubApiTarget } = await import('./control-plane.js');
  const [remote, local] = await Promise.all([
    resolveHubApiTarget(undefined, { quiet: true, preferLocal: false }).catch(() => null),
    resolveHubApiTarget(undefined, { quiet: true, preferLocal: true }).catch(() => null),
  ]);
  if (!remote || !usesRepoHub(local?.url, remote.url, projectRoot, !!deployedHubApiTarget()))
    return null;
  const ref = projectRoot ? await projectRepoRef(projectRoot) : { repo: '' };
  if (!ref) return null;
  let host = remote.url;
  try {
    host = new URL(remote.url).host;
  } catch {
    // keep the raw URL
  }
  return { target: remote, host, repo: ref.repo, ...(ref.subdir ? { subdir: ref.subdir } : {}) };
}

/**
 * The cloud checkpoints of the multi-repo project a folder of clones is linked
 * to, from the hub that builds its boxes (the control box when one is set, else
 * this machine's). Filed by the project and repo set, never by the folder's
 * path, so the path listing never has them. `host` names a remote hub.
 */
async function projectCheckpoints(
  folder: string,
): Promise<{ host?: string; groups: HubApiCheckpointListing['projects'] } | undefined> {
  const { resolveHubApiTarget } = await import('./control-plane.js');
  const { folderProjectId } = await import('../control-plane/hub-repos.js');
  const [target, local] = await Promise.all([
    resolveHubApiTarget(undefined, { quiet: true, preferLocal: false }).catch(() => null),
    resolveHubApiTarget(undefined, { quiet: true, preferLocal: true }).catch(() => null),
  ]);
  if (!target) return undefined;
  const r = await withHubTargetQuiet(target, async (client) => {
    const projectId = await folderProjectId(client, folder);
    return projectId ? (await client.listCheckpoints({ projectId })).projects : undefined;
  });
  if (!r.ok || !r.value) return undefined;
  let host: string | undefined;
  if (!local || local.url !== target.url) {
    try {
      host = new URL(target.url).host;
    } catch {
      host = target.url;
    }
  }
  return { ...(host ? { host } : {}), groups: r.value };
}

/** Run `fn` against the repo hub; a failure is reported as a warning and yields undefined. */
async function onRepoHub<T>(
  hub: RepoHub,
  fn: (client: HubApiClient) => Promise<T>,
): Promise<T | undefined> {
  const r = await withHubTargetQuiet(hub.target, fn);
  if (r.ok) return r.value;
  // An older hub answers a `?repo=` query with invalid_request (project required).
  const old = /project is required/i.test(r.error);
  log.warn(
    old
      ? `the hub at ${hub.host} does not list checkpoints by repo yet (upgrade it: \`agentbox hub update\`)`
      : `the hub at ${hub.host}: ${r.error}`,
  );
  return undefined;
}

const lsSub = new Command('ls')
  .description(
    "List this project's checkpoints (both docker and cloud, on this machine and on the hub that owns its cloud boxes); -g for all projects",
  )
  .option('-g, --global', 'include checkpoints from all projects')
  .action(async (opts: { global?: boolean }) => {
    try {
      const project = opts.global ? undefined : (await findProjectRoot(process.cwd())).root;
      const repoHub = await resolveRepoHub(project);
      const where = (local: boolean): string | undefined =>
        repoHub ? (local ? 'local' : `hub ${repoHub.host}`) : undefined;
      const remote = repoHub
        ? await onRepoHub(repoHub, (client) =>
            opts.global
              ? client.listCheckpoints({ global: true })
              : client.listCheckpoints({
                  repo: repoHub.repo,
                  ...(repoHub.subdir ? { subdir: repoHub.subdir } : {}),
                }),
          )
        : undefined;
      const ofProject = project && !opts.global ? await projectCheckpoints(project) : undefined;
      await withHubClient({ preferLocal: true }, async (client) => {
        const listing = await client.listCheckpoints({ project, global: opts.global });
        if (opts.global) {
          const groups = [
            ...listing.projects.map((p) => ({ p, local: true })),
            ...(remote?.projects ?? []).map((p) => ({ p, local: false })),
          ].filter(({ p }) => p.items.length > 0);
          if (groups.length === 0) {
            process.stdout.write('no checkpoints found\n');
            return;
          }
          let first = true;
          for (const { p, local } of groups) {
            // A repo group's label already names the repo (and folder).
            const loc = p.repo
              ? undefined
              : p.unmatched
                ? `unmatched, remove with --segment ${p.segment}`
                : (p.projectRoot ?? '(project config not found)');
            const at = where(local);
            process.stdout.write(
              `${first ? '' : '\n'}${p.label}${loc ? `  (${loc})` : ''}${at ? `  [${at}]` : ''}\n`,
            );
            first = false;
            for (const c of p.items) process.stdout.write(`  ${itemRow(c)}\n`);
          }
          return;
        }
        const rows = [
          ...(listing.projects[0]?.items ?? []).map((c) => itemRow(c, where(true))),
          ...(remote?.projects[0]?.items ?? []).map((c) => itemRow(c, where(false))),
          ...(ofProject?.groups ?? []).flatMap((g) =>
            g.items.map((c) =>
              itemRow(
                c,
                [ofProject?.host && `hub ${ofProject.host}`, g.label].filter(Boolean).join(', '),
              ),
            ),
          ),
        ];
        if (rows.length === 0) {
          process.stdout.write(`no checkpoints for ${project ?? '(this project)'}\n`);
          return;
        }
        for (const row of rows) process.stdout.write(`${row}\n`);
      });
    } catch (err) {
      handleLifecycleError(err);
    }
  });

/** The rows named `ref` (optionally for `provider`) in a listing's first project. */
function matching(
  listing: { projects: { items: HubApiCheckpointItem[] }[] } | undefined,
  ref: string,
  provider?: string,
): HubApiCheckpointItem[] {
  return (listing?.projects[0]?.items ?? []).filter(
    (c) => c.name === ref && (provider === undefined || c.provider === provider),
  );
}

/**
 * Where `ref` lives: this machine's store (by path) and/or the repo hub's (by
 * repo). Refuses (returns an error string) a name found in both without
 * `--local` / `--remote`, so `rm` and `set-default` never act on the wrong one.
 */
async function locateCheckpoint(
  client: HubApiClient,
  projectRoot: string,
  repoHub: RepoHub | null,
  ref: string,
  opts: { provider?: string; local?: boolean; remote?: boolean },
): Promise<
  | { at: 'local'; rows: HubApiCheckpointItem[] }
  | { at: 'hub'; rows: HubApiCheckpointItem[]; hub: RepoHub }
  | { error: string }
> {
  if (opts.local && opts.remote) return { error: 'pass either --local or --remote, not both' };
  if (opts.remote && !repoHub) {
    return { error: 'no remote hub owns this project (or it has no origin); drop --remote' };
  }
  const local = opts.remote
    ? []
    : matching(await client.listCheckpoints({ project: projectRoot }), ref, opts.provider);
  const remote =
    repoHub && !opts.local
      ? matching(
          await onRepoHub(repoHub, (c) =>
            c.listCheckpoints({
              repo: repoHub.repo,
              ...(repoHub.subdir ? { subdir: repoHub.subdir } : {}),
            }),
          ),
          ref,
          opts.provider,
        )
      : [];
  if (local.length > 0 && remote.length > 0) {
    return {
      error: `checkpoint ${ref} exists both on this machine and on the hub at ${repoHub?.host ?? ''}; pass --local or --remote`,
    };
  }
  if (remote.length > 0 && repoHub) return { at: 'hub', rows: remote, hub: repoHub };
  if (local.length > 0) return { at: 'local', rows: local };
  return { error: `checkpoint not found: ${ref} (see \`agentbox checkpoint ls\`)` };
}

const setDefaultSub = new Command('set-default')
  .description(
    'Pin a checkpoint as the project default (box.defaultCheckpoint), or as the hub default for this repo when the checkpoint lives on the hub',
  )
  .argument('[ref]', 'checkpoint name (omit with --clear)')
  .option('--clear', 'unset the project default instead of setting one')
  .option(
    '--provider <name>',
    'set the default for only this provider; without it, sets the cross-provider fallback',
  )
  .option('--local', "use this machine's checkpoint (when the name also exists on the hub)")
  .option('--remote', "use the hub's checkpoint for this repo (when the name also exists here)")
  .action(
    async (
      ref: string | undefined,
      opts: { clear?: boolean; provider?: string; local?: boolean; remote?: boolean },
    ) => {
      try {
        const projectRoot = (await findProjectRoot(process.cwd())).root;
        const providerArg = opts.provider as ProviderKind | undefined;
        if (providerArg !== undefined && !checkpointProviders().includes(providerArg)) {
          throw new Error(
            `unknown provider '${opts.provider ?? ''}' (known: ${checkpointProviders().join(', ')})`,
          );
        }
        const configKey = defaultCheckpointConfigKey(providerArg);
        // Only BUILT-IN providers have a `box.defaultCheckpoint<P>` key; for a
        // plugin, `defaultCheckpointConfigKey` falls back to the generic
        // `box.defaultCheckpoint`, which EVERY provider without its own default
        // reads. Writing that silently under a `--provider` flag would hand a
        // plugin's snapshot to docker boxes, so say so instead of implying a
        // per-provider write happened.
        const perProvider = configKey !== 'box.defaultCheckpoint';
        const label =
          providerArg && perProvider
            ? `${providerArg} default checkpoint`
            : 'project default checkpoint';
        if (opts.clear) {
          if (ref !== undefined) throw new Error('pass either a <ref> or --clear, not both');
          if (opts.remote) {
            // The hub's default for this repo + provider.
            if (!providerArg) throw new Error('--clear --remote needs --provider');
            const repoHub = await resolveRepoHub(projectRoot);
            if (!repoHub) throw new Error('no remote hub owns this project (or it has no origin)');
            const res = await onRepoHub(repoHub, (c) =>
              c.setCheckpointDefault({
                repo: repoHub.repo,
                ...(repoHub.subdir ? { subdir: repoHub.subdir } : {}),
                provider: providerArg,
                ref: null,
              }),
            );
            if (!res) {
              process.exitCode = 1;
              return;
            }
            process.stdout.write(
              res.previous
                ? `cleared the hub's ${providerArg} default for ${res.repo} (was ${res.previous})\n`
                : `the hub had no ${providerArg} default for ${res.repo}\n`,
            );
            return;
          }
          // Pure local config write — no hub round-trip needed to CLEAR a pointer.
          const rr = await unsetConfigValue('project', configKey, projectRoot);
          process.stdout.write(
            rr.existed
              ? `cleared ${label}   (wrote ${rr.path})\n`
              : `no ${label} was set   (${rr.path})\n`,
          );
          return;
        }
        if (ref === undefined)
          throw new Error('missing <ref> (or pass --clear to unset the default)');
        const repoHub = await resolveRepoHub(projectRoot);
        // Validate the ref against the listings (agree with `ls`/`rm`). A ref on
        // the hub becomes the hub's default for this repo; a local one is written
        // into the LOCAL project config (there is no config route).
        await withHubClient({ preferLocal: true }, async (client) => {
          const found = await locateCheckpoint(client, projectRoot, repoHub, ref, {
            ...(providerArg ? { provider: providerArg } : {}),
            ...(opts.local ? { local: true } : {}),
            ...(opts.remote ? { hub: true } : {}),
          });
          if ('error' in found) {
            // Don't throw a plain Error here — withHubClient's mapper would render it
            // as a "can't reach the hub" transport failure.
            log.error(found.error);
            process.exitCode = 2;
            return;
          }
          if (found.at === 'hub') {
            const providers = [...new Set(found.rows.map((c) => c.provider))];
            const provider = providerArg ?? (providers.length === 1 ? providers[0] : undefined);
            if (!provider) {
              log.error(
                `checkpoint ${ref} exists on the hub for ${providers.join(', ')}; pass --provider`,
              );
              process.exitCode = 2;
              return;
            }
            const hub = found.hub;
            const res = await onRepoHub(hub, (c) =>
              c.setCheckpointDefault({
                repo: hub.repo,
                ...(hub.subdir ? { subdir: hub.subdir } : {}),
                provider,
                ref,
              }),
            );
            if (!res) {
              process.exitCode = 1;
              return;
            }
            process.stdout.write(
              `the hub's ${provider} default for ${res.repo}${res.subdir ? ` (${res.subdir})` : ''} = ${ref}   (hub ${hub.host})\n`,
            );
            return;
          }
          if (providerArg !== undefined && !perProvider) {
            log.warn(
              `${providerArg} is a plugin provider, which has no per-provider default key — ` +
                `this sets the cross-provider ${configKey}, used by every provider without its own default.`,
            );
          }
          const rr = await setConfigValue('project', configKey, ref, projectRoot);
          process.stdout.write(`${label} = ${ref}   (wrote ${rr.path})\n`);
        });
      } catch (err) {
        handleLifecycleError(err);
      }
    },
  );

const rmSub = new Command('rm')
  .description(
    'Delete a checkpoint (any provider that has it), here or on the hub that owns this project',
  )
  .argument('<ref>', 'checkpoint name')
  .option('-y, --yes', 'skip the confirmation prompt')
  .option('--provider <name>', "delete only from this provider's store (default: all)")
  .option('--local', "delete this machine's checkpoint (when the name also exists on the hub)")
  .option('--remote', "delete the hub's checkpoint for this repo (when the name also exists here)")
  .option(
    '--segment <segment>',
    'delete from an unmatched store group listed by `ls -g` (with --remote for one on the hub)',
  )
  .action(
    async (
      ref: string,
      opts: {
        yes?: boolean;
        provider?: string;
        local?: boolean;
        remote?: boolean;
        segment?: string;
      },
    ) => {
      try {
        const projectRoot = (await findProjectRoot(process.cwd())).root;
        if (!opts.yes) {
          const ok = await confirm({ message: `Delete checkpoint ${ref}?`, initialValue: false });
          if (!ok) {
            log.info('cancelled');
            return;
          }
        }
        const report = (res: HubApiCheckpointRemove, where: string): void => {
          for (const p of res.removed) {
            process.stdout.write(`removed ${p} checkpoint ${ref}${where ? `  [${where}]` : ''}\n`);
          }
          for (const key of res.clearedKeys) log.info(`cleared project ${key} (was ${ref})`);
          for (const p of res.clearedHubDefaults ?? []) {
            log.info(`cleared the hub's ${p} default (was ${ref})`);
          }
          for (const key of res.warnedKeys) {
            log.warn(
              `${key} = ${ref} is set outside the per-project config (global or agentbox.yaml defaults) — clear it manually`,
            );
          }
        };
        const provider = opts.provider !== undefined ? { provider: opts.provider } : {};
        if (opts.segment) {
          const repoHub = opts.remote ? await resolveRepoHub(undefined) : null;
          if (opts.remote && !repoHub)
            throw new Error('no remote hub is configured; drop --remote');
          if (repoHub) {
            const res = await onRepoHub(repoHub, (c) =>
              c.deleteCheckpoint({ segment: opts.segment ?? '', ref, ...provider }),
            );
            if (res) report(res, `hub ${repoHub.host}`);
            else process.exitCode = 1;
            return;
          }
          await withHubClient({ preferLocal: true }, async (client) => {
            report(
              await client.deleteCheckpoint({ segment: opts.segment ?? '', ref, ...provider }),
              '',
            );
          });
          return;
        }
        const repoHub = await resolveRepoHub(projectRoot);
        await withHubClient({ preferLocal: true }, async (client) => {
          const found = await locateCheckpoint(client, projectRoot, repoHub, ref, {
            ...provider,
            ...(opts.local ? { local: true } : {}),
            ...(opts.remote ? { hub: true } : {}),
          });
          if ('error' in found) {
            log.error(found.error);
            process.exitCode = 2;
            return;
          }
          if (found.at === 'hub') {
            const hub = found.hub;
            const res = await onRepoHub(hub, (c) =>
              c.deleteCheckpoint({
                repo: hub.repo,
                ...(hub.subdir ? { subdir: hub.subdir } : {}),
                ref,
                ...provider,
              }),
            );
            if (res) report(res, `hub ${hub.host}`);
            else process.exitCode = 1;
            return;
          }
          report(
            await client.deleteCheckpoint({ project: projectRoot, ref, ...provider }),
            repoHub ? 'local' : '',
          );
        });
      } catch (err) {
        handleLifecycleError(err);
      }
    },
  );

export const checkpointCommand = new Command('checkpoint')
  .alias('checkpoints')
  .description('List and manage project checkpoints (warm box state new boxes can start from)')
  .addCommand(createSub)
  .addCommand(lsSub, { isDefault: true })
  .addCommand(setDefaultSub)
  .addCommand(rmSub);
