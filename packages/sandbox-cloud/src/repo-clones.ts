/**
 * Host clones of a cloud box's repos that this machine has no checkout of
 * (`repos:` / `--repo` URLs, multi-repo Phase 5). Each lives at
 * `~/.agentbox/repo-clones/<box id>/<path>` for the box's life: it is that
 * repo's host folder, which pushes (`--host-only` included) and resync use.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { execa } from 'execa';
import { realGit, type BoxRepoSource } from '@agentbox/core';
import { STATE_DIR } from '@agentbox/sandbox-core';

export function repoClonesDir(boxId: string): string {
  return join(STATE_DIR, 'repo-clones', boxId);
}

/**
 * The `git` argv for a host clone. An entry a committed file named may only
 * use https and ssh: no `file://`, no `ext::`, no other transport, whatever
 * the URL says (the CLI refuses those already; this is the second lock).
 */
export function hostCloneArgs(r: BoxRepoSource, dest: string): string[] {
  const protocols = r.untrusted
    ? [
        '-c',
        'protocol.allow=never',
        '-c',
        'protocol.https.allow=always',
        '-c',
        'protocol.ssh.allow=always',
      ]
    : [];
  return [...protocols, 'clone', ...(r.base ? ['--branch', r.base] : []), '--', r.url ?? '', dest];
}

/**
 * The user's own ssh command with `BatchMode=yes` appended: an unknown host
 * key or a passphrase with no agent fails instead of prompting on a terminal
 * nobody is watching (`GIT_TERMINAL_PROMPT` does not reach ssh).
 */
export function batchSshCommand(userCommand: string | undefined): string {
  const base = userCommand?.trim();
  return `${base && base.length > 0 ? base : 'ssh'} -o BatchMode=yes`;
}

/** Clone `r.url` into `dest` on the host, failing fast on any prompt. */
export async function cloneRepoOnHost(r: BoxRepoSource, dest: string): Promise<void> {
  let userSsh = process.env.GIT_SSH_COMMAND;
  if (!userSsh) {
    const cfg = await execa(realGit(), ['config', '--get', 'core.sshCommand'], { reject: false });
    userSsh = cfg.exitCode === 0 ? String(cfg.stdout ?? '') : undefined;
  }
  await mkdir(join(dest, '..'), { recursive: true });
  const res = await execa(realGit(), hostCloneArgs(r, dest), {
    reject: false,
    stdin: 'ignore',
    env: { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: batchSshCommand(userSsh) },
    timeout: 15 * 60_000,
  });
  if (res.exitCode !== 0) {
    throw new Error(
      `could not clone ${r.url ?? '?'} for ${r.path}: ${String(res.stderr || res.stdout || '').trim()}`,
    );
  }
}

/**
 * `agentbox/*` branches of each clone under `dir` that have commits its
 * `origin` lacks: after `git push --host-only` they live nowhere else.
 */
export async function unpushedCloneBranches(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const repo = join(dir, name);
    if (!existsSync(join(repo, '.git'))) continue;
    const refs = await execa(
      'git',
      ['-C', repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/agentbox/'],
      { reject: false },
    );
    for (const branch of String(refs.stdout ?? '')
      .split('\n')
      .filter((b) => b.length > 0)) {
      const ahead = await execa(
        'git',
        ['-C', repo, 'rev-list', '--count', branch, '--not', '--remotes=origin'],
        { reject: false },
      );
      if (ahead.exitCode !== 0 || Number(String(ahead.stdout).trim()) > 0) {
        out.push(`${repo} (${branch})`);
      }
    }
  }
  return out;
}

/**
 * Drop a destroyed box's clones, unless one holds commits found nowhere else:
 * then the folder is kept and the returned message says where.
 */
export async function removeRepoClones(boxId: string): Promise<string | null> {
  const dir = repoClonesDir(boxId);
  const unpushed = await unpushedCloneBranches(dir);
  if (unpushed.length > 0) {
    return `kept ${dir}: ${unpushed.join(', ')} has commits its origin does not; push them or delete the folder`;
  }
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  return null;
}

/**
 * Clone folders a killed create left behind: no box record names them, and
 * they are older than `minAgeMs` (a create running right now has no record
 * yet either). Such a box never existed, so nothing in them is the user's.
 */
export async function sweepOrphanRepoClones(
  knownBoxIds: ReadonlySet<string>,
  minAgeMs = 60 * 60_000,
  now = Date.now(),
  root = join(STATE_DIR, 'repo-clones'),
): Promise<string[]> {
  const removed: string[] = [];
  for (const id of await readdir(root).catch(() => [] as string[])) {
    if (knownBoxIds.has(id)) continue;
    const dir = join(root, id);
    const st = await stat(dir).catch(() => null);
    if (!st?.isDirectory() || now - st.mtimeMs < minAgeMs) continue;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    removed.push(dir);
  }
  return removed;
}
