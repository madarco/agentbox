import { confirm, log, makeProgressReporter, openCommandLog } from '@agentbox/cli-kit';
import { sanitizeMnemonic } from '@agentbox/config';
import { Command } from 'commander';
import { resolveBoxOrExit } from '../box-ref.js';
import { streamJobToCompletion } from '../control-plane/job-stream.js';
import { boxOwningHubIsLocal } from '@agentbox/core';
import { withHubClient } from '../control-plane/with-hub.js';
import { BOTS_DIR_REL, botWorkspaceRoot } from '@agentbox/sandbox-core';
import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { missingGitIdentityWarning, readProjectGitIdentity } from '../lib/hub-create-opts.js';
import { handleLifecycleError } from './_errors.js';

/**
 * `--into`, made absolute against the CALLER's working directory.
 *
 * The one thing only this side knows. A cwd is client state and does not travel
 * over an API: the hub is a long-lived daemon started in some arbitrary
 * directory (and may be a control box on another machine entirely), so a
 * relative path sent as-is would land the clone's workspace — and its project
 * registration — wherever that daemon happens to live. The API refuses a
 * relative `into` for exactly that reason, so resolving here is what keeps
 * `agentbox clone --into ./svc` meaning what the user typed.
 *
 * Note the asymmetry that follows and is intended: the path is resolved against
 * YOUR cwd but names a directory on the HUB's filesystem. They are the same
 * machine for a local hub, which is the case `--into` is for.
 */
export function resolveIntoDir(
  raw: string | undefined,
  cwd: string = process.cwd(),
): string | undefined {
  const t = raw?.trim();
  if (!t) return undefined;
  // A `~` that reached us un-expanded (it was quoted) is the same class of bug
  // one level up: it means "home", and WHOSE home is exactly what a path bound
  // for another machine cannot answer. Resolving it would silently create a
  // directory literally named `~`, so say so instead.
  if (t === '~' || t.startsWith('~/') || t.startsWith('~\\')) {
    throw new Error(
      `--into ${t}: '~' is not expanded here — it names a directory on the hub's machine, whose ` +
        'home is not necessarily yours. Write the path out, or leave --into off for the default ' +
        "~/.agentbox/clones/<name> (resolved in the hub user's home).",
    );
  }
  return isAbsolute(t) ? t : resolve(cwd, t);
}

/**
 * What the confirm prompt shows when `--into` is absent.
 *
 * DISPLAY ONLY, and deliberately a second copy of the hub's rule rather than a
 * shared one: the hub resolves the real path against ITS own home and project
 * registry, and its answer is what the command reports when the clone lands. A
 * divergence therefore shows up as a prompt that disagrees with the result,
 * which is visible, instead of a wrong path the CLI talked the hub into.
 */
export function defaultCloneDisplay(source: { projectRoot?: string }, cloneName: string): string {
  if (!source.projectRoot) return `~/.agentbox/clones/${cloneName}`;
  return join(botWorkspaceRoot(source.projectRoot), BOTS_DIR_REL, cloneName, 'workspace');
}

interface CloneOpts {
  name?: string;
  provider?: string;
  into?: string;
  all?: boolean;
  yes?: boolean;
  /**
   * `--persistent` / `--no-persistent`. Both are declared so commander leaves
   * this `undefined` when neither was passed — absent means "inherit the source
   * box's persistence", which `false` would silently override.
   */
  persistent?: boolean;
}

/**
 * `agentbox clone <box>` — a new box from the same workspace files and the same
 * `agentbox.yaml`, with a **fresh agent identity**.
 *
 * The clone gets its own workspace directory (default
 * `~/.agentbox/clones/<name>`) on the machine running the hub, and that
 * directory is a real project: `agentbox upload` pushes into the clone and
 * `agentbox download` pulls back out of it, exactly as for any other box. It is
 * a TEMPLATE, not a second checkout — `.git` is not exported, because a
 * git-backed second box is what `agentbox create` already gives you.
 *
 * What is deliberately NOT copied is the agent's config volume and its
 * credential: the new box onboards from scratch, so it generates its own
 * identity and carries no channel pairings. There is no `--with-state`.
 *
 * ONE call, not two: `POST /api/v1/boxes/:id/clone` does the export AND enqueues
 * the create. The export reads the SOURCE BOX, which the hub can reach on every
 * provider, so there is no reason for the CLI to hold a provider handle — and
 * doing it here would have been a second implementation the web UI and the tray
 * could not use (`docs/hub-api-single-path-plan.md`).
 */
/**
 * Where the requester's git identity is read for a clone: the source box's
 * project when that folder is on this machine (its repo-local identity, as a
 * create from it would use), else the working directory, which resolves to the
 * global identity outside a repo.
 */
export function cloneIdentityDir(projectRoot: string | undefined, cwd = process.cwd()): string {
  return projectRoot && existsSync(projectRoot) ? projectRoot : cwd;
}

export const cloneCommand = new Command('clone')
  .description("Create a new box from another box's workspace files, with a fresh agent identity")
  .argument('<box>', 'source box ref: project index, id, id prefix, name, or container')
  .option('-n, --name <name>', 'name for the new box (default: <source>-clone)')
  .option('-p, --provider <name>', "provider for the new box (default: the source box's)")
  .option(
    '--into <dir>',
    "dir for the clone's workspace on the hub's machine (relative paths resolve against your cwd; default: ~/.agentbox/clones/<name>)",
  )
  .option(
    '--all',
    'also carry generated dirs (node_modules, dist, build, .venv, ...) into the clone',
  )
  .option(
    '--persistent',
    'always-on clone (default: inherit the source box — a service box clones to a service box)',
  )
  .option('--no-persistent', 'expendable clone even when the source box is always-on')
  .option('-y, --yes', 'skip the confirmation prompt')
  .action(async (idOrName: string, opts: CloneOpts) => {
    const cmdLog = openCommandLog('clone');
    try {
      const source = await resolveBoxOrExit(idOrName);
      // Display values only — the hub re-resolves both and its answer is the one
      // reported, so a default that ever diverges shows up in the output rather
      // than in a second copy of the naming rule.
      const cloneName = sanitizeMnemonic(opts.name?.trim() || `${source.name}-clone`);
      const providerName = opts.provider ?? source.provider ?? 'docker';
      const into = resolveIntoDir(opts.into);

      if (!opts.yes) {
        const ok = await confirm({
          message:
            `Clone ${source.name} into a new ${providerName} box "${cloneName}"?\n` +
            `  workspace files -> ${into ?? defaultCloneDisplay(source, cloneName)} (on the hub's machine)\n` +
            `  the agent onboards fresh (no credential, no state dir carried over)`,
          initialValue: true,
        });
        if (!ok) {
          log.info('cancelled');
          return;
        }
      }

      // The clone commits as whoever asked for it, exactly like a create: on a
      // hub several people use, the hub default is someone else.
      const identity = readProjectGitIdentity(cloneIdentityDir(source.projectRoot));
      if ('problem' in identity) log.warn(missingGitIdentityWarning(identity.problem));

      const s = makeProgressReporter(false);
      s.start(`cloning ${source.name}`);
      const outcome = await withHubClient(
        { preferLocal: boxOwningHubIsLocal(source) },
        async (client) => {
          const staged = await client.cloneBox(source.id, {
            name: opts.name?.trim() || undefined,
            provider: opts.provider?.trim() || undefined,
            into,
            all: opts.all === true,
            persistent: opts.persistent,
            ...('identity' in identity ? { gitIdentity: identity.identity } : {}),
          });
          cmdLog.write(
            `staged: ${String(staged.files)} file(s) -> ${staged.workspace}; job ${staged.jobId}`,
          );
          if (staged.files === 0) {
            s.message(`${source.name}:/workspace had no files to export; the clone starts empty`);
          }
          s.message(`creating ${staged.name}`);
          const result = await streamJobToCompletion(client, staged.jobId, {
            onLine: (line) => {
              s.message(line);
              cmdLog.write(line);
            },
            onStatus: (st) => {
              s.message(`box create: ${st}`);
            },
          });
          return { staged, result };
        },
      );

      if (!outcome) {
        s.stop('failed');
        process.exit(process.exitCode || 1);
      }
      const { staged, result } = outcome;
      if (result.status !== 'done') {
        s.stop('failed');
        log.error(`clone failed: ${result.detail ?? result.job?.error ?? result.status}`);
        process.exit(1);
      }
      s.stop(`box ${staged.name} ready`);
      process.stdout.write(
        `cloned ${source.name} -> ${staged.name}\n` +
          `  workspace: ${staged.workspace} (${String(staged.files)} file(s))\n` +
          (staged.agent
            ? `  runs ${staged.agent} with a FRESH identity — its own gateway token and its own secrets\n`
            : `  the agent has NOT been logged in or onboarded — it starts fresh\n`),
      );
    } catch (err) {
      handleLifecycleError(err);
    } finally {
      cmdLog.close();
    }
  });
