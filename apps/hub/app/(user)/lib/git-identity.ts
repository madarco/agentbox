// A person's commit identity, and the identity a box they own commits as.
//
// On a hub with users a box commits as its owner, whoever started it: their
// profile `git.name`/`git.email`, else their name with their GitHub noreply
// address. The hub's own default (`git.identity.*`) serves only a hub without
// users. Stored per user, `0600`, next to their GitHub link.
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { STATE_DIR, withFileLock } from '@agentbox/config';
import type { UserGitIdentity } from '@agentbox/hub-api';
import {
  parseGitIdentity,
  resolveOwnerGitIdentity,
  type BoxOwnerStamp,
  type GitIdentity,
  type ResolvedGitIdentity,
} from '@agentbox/core';
import { hasUsers, userNames } from '../../(iam)/lib/people';
import { createGitIdentity } from '../../(system)/lib/git-identity';
import { githubLinks } from './github-service';

const USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function gitIdentityPath(userId: string, dir = join(STATE_DIR, 'hub')): string {
  if (!USER_ID_RE.test(userId)) throw new Error('bad user id');
  return join(dir, 'users', userId, 'git-identity.json');
}

/** The person's own identity, or null when they have not set one. */
export async function readUserGitIdentity(
  userId: string,
  dir?: string,
): Promise<GitIdentity | null> {
  try {
    const raw = JSON.parse(await readFile(gitIdentityPath(userId, dir), 'utf8')) as unknown;
    const parsed = parseGitIdentity(raw);
    return parsed.ok ? parsed.value : null;
  } catch {
    return null;
  }
}

/** Set (or, with null, clear) the person's identity. */
export async function writeUserGitIdentity(
  userId: string,
  identity: GitIdentity | null,
  dir?: string,
): Promise<void> {
  const path = gitIdentityPath(userId, dir);
  await withFileLock(path, async () => {
    if (identity === null) {
      await rm(path, { force: true });
      return;
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${String(process.pid)}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(identity)}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  });
}

export interface OwnerIdentityDeps {
  hasUsers?: () => boolean;
  profile?: (userId: string) => Promise<GitIdentity | null>;
  name?: (userId: string) => Promise<string | undefined>;
  noreply?: (userId: string) => Promise<string | undefined>;
  hubDefault?: (requested: GitIdentity | undefined) => Promise<ResolvedGitIdentity | undefined>;
}

/**
 * The identity a new box commits as. A box with an owner on a hub with users
 * commits as that owner (or the create fails naming them); anything else keeps
 * the old order: the request's identity, then the hub default.
 */
export async function boxCreateGitIdentity(
  requested: GitIdentity | undefined,
  owner: BoxOwnerStamp,
  deps: OwnerIdentityDeps = {},
): Promise<ResolvedGitIdentity | undefined> {
  const users = (deps.hasUsers ?? hasUsers)();
  const ownerId = owner.ownerUserId;
  if (!users || !ownerId) return (deps.hubDefault ?? createGitIdentity)(requested);
  const name =
    (await (deps.name ?? ((id) => userNames([id]).then((m) => m.get(id))))(ownerId)) ?? undefined;
  const [profile, noreply] = await Promise.all([
    (deps.profile ?? ((id) => readUserGitIdentity(id)))(ownerId),
    (
      deps.noreply ??
      ((id) =>
        githubLinks()
          .read(id)
          .then((r) => r?.noreply))
    )(ownerId),
  ]);
  const result = resolveOwnerGitIdentity({
    ownerUserId: ownerId,
    ...(owner.createdByUserId ? { createdByUserId: owner.createdByUserId } : {}),
    ...(requested ? { request: requested } : {}),
    owner: {
      ...(profile ? { profile } : {}),
      ...(name ? { name } : {}),
      ...(noreply ? { noreply } : {}),
    },
    ...(name ? { ownerLabel: name } : {}),
  });
  if (!result.ok) throw new NoOwnerGitIdentityError(result.error);
  return result.identity;
}

/** Nothing resolves for the owner: not a failure to read, an identity they lack. */
export class NoOwnerGitIdentityError extends Error {
  override name = 'NoOwnerGitIdentityError';
}

/**
 * The person's own identity, and what a box of theirs created by someone else
 * (or from the web) commits as: `effective` null when nothing resolves. A
 * failure to read (the user table, the GitHub link store) throws, so a reader
 * can say "unavailable" rather than "not set".
 */
export async function describeUserGitIdentity(
  userId: string,
  deps: OwnerIdentityDeps = {},
): Promise<UserGitIdentity> {
  const identity = await (deps.profile ?? ((id) => readUserGitIdentity(id)))(userId);
  try {
    const resolved = await boxCreateGitIdentity(undefined, { ownerUserId: userId }, deps);
    return { identity, effective: resolved ?? null };
  } catch (err) {
    // By name: the hub server may hold another bundle's copy of the class.
    if (err instanceof Error && err.name === 'NoOwnerGitIdentityError') {
      return { identity, effective: null };
    }
    throw err;
  }
}

/** The in-box command that makes `identity` the box's global author and committer. */
export function boxGitIdentityArgv(identity: GitIdentity): string[] {
  // A login shell, so the box's own `GIT_CONFIG_GLOBAL` (docker's box-owned
  // file) is the one written, exactly as at create.
  return [
    'bash',
    '-lc',
    'git config --global user.name "$1" && git config --global user.email "$2"',
    'bash',
    identity.name,
    identity.email,
  ];
}

/**
 * The reassign step for git (multi-user phase 4's handler runs it): resolve
 * the NEW owner's identity and write it into the box through `exec` (the box
 * provider's exec as `vscode`). Push and PR tokens need no step: the relay
 * resolves them from the current owner on every call. Throws, naming the new
 * owner, when they have no identity; the reassign then stops.
 */
export async function reassignBoxGitIdentity(input: {
  newOwnerUserId: string;
  exec: (argv: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  deps?: OwnerIdentityDeps;
}): Promise<ResolvedGitIdentity> {
  const identity = await boxCreateGitIdentity(
    undefined,
    { ownerUserId: input.newOwnerUserId },
    { ...input.deps, hasUsers: () => true },
  );
  if (!identity) throw new Error('no git identity resolved for the new owner');
  const r = await input.exec(boxGitIdentityArgv(identity));
  if (r.exitCode !== 0) {
    throw new Error(
      `could not set the box's git identity (exit ${String(r.exitCode)}): ${(r.stderr || r.stdout).trim()}`,
    );
  }
  return identity;
}
