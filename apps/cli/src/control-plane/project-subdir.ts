/**
 * Where a project sits inside its repo, and which repo, as a hub keys the
 * checkpoints of the boxes its worker builds (docs/hub-checkpoints-plan.md).
 */
import { realpath } from 'node:fs/promises';
import { relative } from 'node:path';
import { execa } from 'execa';
import { normalizeProjectSubdir, stripRepoUrlCredentials } from '@agentbox/config';
import { remoteAliasOf } from '@agentbox/sandbox-core';
import { readGitOriginUrl } from '@agentbox/sandbox-cloud';

/**
 * The project root relative to its repo's top level (`packages/api`), or
 * undefined at the repo root, outside a repo, or for a folder that does not
 * normalize (never sent rather than refused by the hub).
 */
export async function projectSubdirOf(projectRoot: string): Promise<string | undefined> {
  const r = await execa('git', ['-C', projectRoot, 'rev-parse', '--show-toplevel'], {
    reject: false,
  });
  const top = (r.stdout ?? '').trim();
  if (r.exitCode !== 0 || top.length === 0) return undefined;
  const [topReal, rootReal] = await Promise.all([
    realpath(top).catch(() => top),
    realpath(projectRoot).catch(() => projectRoot),
  ]);
  const rel = relative(topReal, rootReal);
  if (rel.startsWith('..')) return undefined;
  const norm = normalizeProjectSubdir(rel);
  return norm ? norm : undefined;
}

/**
 * The repo + folder a hub lists this project's checkpoints by: the origin with
 * any `~/.ssh/config` alias expanded (the hub never expands one) and any
 * credentials in it removed, and the folder. Undefined for a project with no origin.
 */
export async function projectRepoRef(
  projectRoot: string,
): Promise<{ repo: string; subdir?: string } | undefined> {
  const origin = await readGitOriginUrl(projectRoot).catch(() => undefined);
  if (!origin) return undefined;
  const alias = await remoteAliasOf(origin).catch(() => undefined);
  const subdir = await projectSubdirOf(projectRoot);
  // The repo travels in a query string (proxy access logs) and may be echoed in
  // an error, so an https origin's `user:token@` never leaves this machine. The
  // hub's repo key ignores userinfo, so the scope is the same either way.
  const repo = stripRepoUrlCredentials(alias ? alias.expanded : origin);
  return { repo, ...(subdir ? { subdir } : {}) };
}
