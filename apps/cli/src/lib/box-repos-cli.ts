/**
 * The `--repo` flag and the create summary's repo lines, shared by
 * `agentbox create` and the agent commands.
 */
import { confirm, isCancel, log } from '@clack/prompts';
import type { BoxRepoSource } from '@agentbox/core';
import { loadReposSpec, ReposConfigError } from '@agentbox/ctl';
import { BoxReposError, describeBoxRepos, resolveCreateRepos } from './box-repos.js';

export const REPO_FLAG_HELP =
  "a repo for the box: a URL or a folder on this machine, optionally :<path> (its folder under /workspace) and @<base> (the branch the box branch starts from), e.g. --repo git@github.com:acme/web.git:web@develop. Repeatable; replaces agentbox.yaml's repos: for this box. A folder starts with ./, ../, ~/ or /. In a repo, the listed repos are the extras; in a folder of clones, every repo.";

/**
 * Resolve the box's repos and print where each comes from. Undefined when
 * nothing declares any (the folder scan decides, and the output is as before).
 * A refusal or a malformed `repos:` exits 1.
 */
export async function resolveReposOrExit(args: {
  workspace: string;
  flags: readonly string[] | undefined;
  isDocker: boolean;
  /** `--carry-yes`: also accepts a committed `repos:` (else `AGENTBOX_CARRY_YES=1`). */
  carryYes?: boolean;
  onClose: () => void;
}): Promise<BoxRepoSource[] | undefined> {
  let repos: BoxRepoSource[] | undefined;
  try {
    repos = await resolveCreateRepos({
      workspace: args.workspace,
      flags: args.flags,
      cwd: process.cwd(),
      isDocker: args.isDocker,
      onWarn: (m) => log.warn(m),
      approveCommitted: (urls) =>
        approveCommittedOnTerminal(
          urls,
          args.carryYes ?? process.env.AGENTBOX_CARRY_YES === '1',
          Boolean(process.stdin.isTTY),
        ),
    });
  } catch (err) {
    if (err instanceof BoxReposError || err instanceof ReposConfigError) {
      log.error(err instanceof ReposConfigError ? `agentbox.yaml: ${err.message}` : err.message);
      args.onClose();
      process.exit(1);
    }
    throw err;
  }
  if (repos) log.info(['repos:', ...describeBoxRepos(repos).map((l) => `  ${l}`)].join('\n'));
  return repos;
}

/**
 * The question for a committed `repos:`, asked like the `carry:` one: the
 * repos are copied or cloned with this machine's git credentials into a box a
 * file in the repo asked for. `--carry-yes` answers it; `-y` alone does not; a
 * run with no terminal and no `--carry-yes` is refused.
 */
export async function approveCommittedOnTerminal(
  urls: readonly string[],
  carryYes: boolean,
  interactive: boolean,
  ask: (message: string) => Promise<unknown> = (message) => confirm({ message }),
): Promise<boolean> {
  const list = urls.map((u) => `  ${u}`).join('\n');
  if (carryYes) {
    log.info(`repos: approved by --carry-yes:\n${list}`);
    return true;
  }
  if (!interactive) {
    throw new BoxReposError(
      `this repo's agentbox.yaml adds repos to the box (${urls.join(', ')}); approve them with --carry-yes (or AGENTBOX_CARRY_YES=1) on a run with no terminal`,
    );
  }
  const answer = await ask(
    `This repo's agentbox.yaml adds these repos to the box, copied or cloned with your git credentials:\n${list}\nAdd them?`,
  );
  return !isCancel(answer) && answer === true;
}

/**
 * What declares repos for a create from `workspace`, for the message of a
 * route that cannot take them yet; null when nothing does.
 */
export async function declaresRepos(
  workspace: string,
  flags: readonly string[] | undefined,
): Promise<string | null> {
  if (flags && flags.length > 0) return '--repo';
  try {
    return (await loadReposSpec(workspace)) !== undefined ? "agentbox.yaml's repos:" : null;
  } catch (err) {
    // A broken list still declares repos: refuse rather than build without it.
    if (err instanceof ReposConfigError) return `agentbox.yaml's repos: (${err.message})`;
    throw err;
  }
}
