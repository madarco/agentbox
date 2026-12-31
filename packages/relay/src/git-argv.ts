/**
 * Checks on the values a BOX puts into a git command the HOST runs: the remote
 * it names and the branch it says it is on. Both land in git's argv as
 * positionals, where git reads a leading `-` as an option (and some options
 * name a program to run) and anything that is not a configured remote as a URL
 * or a path to push to with the host's credentials.
 */
import { existsSync } from 'node:fs';
import { realGit } from '@agentbox/core';
import { execa } from 'execa';

/** A remote name, never an option, a URL or a `transport::address`. */
const REMOTE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;

/**
 * Why the host must not use the remote a box named, or null when it may. Only a
 * remote configured in the host repo passes. A host with no checkout
 * (`repoDir` missing) pushes to the registered origin whatever the name, so
 * there it only has to be a name. No remote given means the default one.
 */
export async function boxRemoteRefusal(repoDir: string, remote: unknown): Promise<string | null> {
  if (remote === undefined || remote === null) return null;
  if (typeof remote !== 'string') return 'the git remote must be a name';
  const isName = REMOTE_NAME.test(remote);
  if (repoDir.length === 0 || !existsSync(repoDir)) {
    return isName ? null : `'${remote}' is not a git remote name`;
  }
  const r = await execa(realGit(), ['-C', repoDir, 'remote'], { reject: false });
  if (r.exitCode !== 0) {
    return `could not list the git remotes of ${repoDir}: ${(r.stderr ?? '').trim() || 'git failed'}`;
  }
  const configured = (r.stdout ?? '').split('\n').filter(Boolean);
  // The leading `-` is refused even when configured: a docker box shares the
  // host's `.git/config` and could add a remote of that name.
  if (configured.includes(remote) && !remote.startsWith('-')) return null;
  return (
    `'${remote}' is not a git remote of ${repoDir} on the host` +
    (configured.length > 0 ? ` (its remotes: ${configured.join(', ')})` : '') +
    `. A box can only use a remote configured there; add it on the host with \`git remote add\`.`
  );
}

/**
 * May this branch name go into a host git command as a positional or a refspec
 * half? Git's own ref rules, plus no leading `+` (a forced refspec). A cloud
 * box answers its branch itself, so the answer is not trusted to be one.
 */
export function isPlainBranchArg(branch: string): boolean {
  return (
    branch.length > 0 &&
    !/^[-+]/.test(branch) &&
    !/[\u0000-\u0020\u007f~^:?*[\\]/.test(branch) &&
    !branch.includes('..') &&
    !branch.includes('@{')
  );
}
