/**
 * The bundle a box's push travels in, and the host half that makes it fetchable.
 *
 * A box is seeded by a shallow clone (`seedFromGitClone`). A plain
 * `git bundle create <file> <branch>` in a shallow repo stops at the shallow
 * boundary yet declares no prerequisites, so only a host repo that already has
 * the boundary's parents can take it: a PC checkout can, a control box's empty
 * scratch repo cannot ("Failed to traverse parents").
 *
 * So the box bundles with real prerequisites and the host fetches them from the
 * push target first, with its own credentials. The thin bundle also excludes
 * the box's remote-tracking refs of the push remote, so a push ships its new
 * commits rather than the whole shallow window (tens of MB on a big repo).
 */
import { open } from 'node:fs/promises';
import { realGit } from '@agentbox/core';
import { execa } from 'execa';

/** Local helper — sandbox-cloud's `quoteShellArg` would be a cross-package import. */
function shellQuote(arg: string): string {
  if (arg.length === 0) return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

/**
 * The in-box command that writes `bundlePath` for `branch`.
 *
 * Each tier is used only when it has something to bundle (git refuses an empty
 * bundle), checked with `rev-list` so a real `bundle create` error surfaces:
 *
 * 1. `thin`: also exclude the remote's tracking refs, the usual push;
 * 2. exclude the shallow boundary only (the branch already sits on a tracking
 *    ref, or `thin` is off);
 * 3. the plain full bundle, when the branch tip is itself a boundary commit.
 *    Only a host that already has its parents (a PC checkout) can take that
 *    one, as before.
 */
export function boxBundleCommand(args: {
  containerPath: string;
  bundlePath: string;
  branch: string;
  remoteName: string;
  thin: boolean;
}): string {
  const dir = shellQuote(args.containerPath);
  const out = shellQuote(args.bundlePath);
  const branch = shellQuote(args.branch);
  const remotes = shellQuote(`--remotes=${args.remoteName}`);
  const tiers = [...(args.thin ? [`${branch} --not ${remotes} $S`] : []), `${branch} --not $S`];
  let cmd = `git bundle create ${out} ${branch}`;
  for (const revs of [...tiers].reverse()) {
    cmd = `if [ -n "$(git rev-list -1 ${revs})" ]; then git bundle create ${out} ${revs}; else ${cmd}; fi`;
  }
  // `--git-path` answers relative to the cwd, hence the `cd`.
  return `cd ${dir} && S=$(cat "$(git rev-parse --git-path shallow)" 2>/dev/null || true) && ${cmd}`;
}

/**
 * A prerequisite fetch that failed for a reason a different base cannot fix
 * (credentials, network, a missing repo), so retrying with another bundle only
 * repeats it.
 */
export function isUnretryableFetchError(stderr: string): boolean {
  return /authentication failed|could not read (username|password)|permission denied|repository not found|could not resolve host|connection (refused|timed out)|unable to access/i.test(
    stderr,
  );
}

/**
 * The commits a bundle says its receiver must already have: the `-<sha>` lines
 * of its text header, which ends at the first empty line.
 */
export async function readBundlePrerequisites(path: string): Promise<string[]> {
  const fh = await open(path, 'r');
  try {
    let header = '';
    const buf = Buffer.alloc(64 * 1024);
    let pos = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      header += buf.subarray(0, bytesRead).toString('latin1');
      const end = header.indexOf('\n\n');
      if (end !== -1) {
        header = header.slice(0, end);
        break;
      }
    }
    const shas: string[] = [];
    for (const line of header.split('\n')) {
      const m = /^-([0-9a-f]{40}|[0-9a-f]{64})(?:\s|$)/.exec(line);
      if (m?.[1]) shas.push(m[1]);
    }
    return shas;
  } finally {
    await fh.close();
  }
}

/**
 * Fetch the prerequisites `repoDir` lacks from `remote`. A scratch repo (or a
 * shallow checkout) takes them at depth 1, as it only needs them to exist; a
 * full checkout fetches them plainly, so it never turns shallow.
 */
export async function fillBundlePrerequisites(args: {
  repoDir: string;
  remote: string;
  prerequisites: readonly string[];
  scratch: boolean;
  env: NodeJS.ProcessEnv;
}): Promise<{ ok: true } | { ok: false; error: string; retryable: boolean }> {
  const missing: string[] = [];
  for (const sha of args.prerequisites) {
    const has = await execa(realGit(), ['-C', args.repoDir, 'cat-file', '-e', `${sha}^{commit}`], {
      reject: false,
    });
    if ((has.exitCode ?? 1) !== 0) missing.push(sha);
  }
  if (missing.length === 0) return { ok: true };
  const shallow =
    args.scratch ||
    (
      await execa(realGit(), ['-C', args.repoDir, 'rev-parse', '--is-shallow-repository'], {
        reject: false,
      })
    ).stdout?.trim() === 'true';
  const fetch = await execa(
    realGit(),
    [
      '-C',
      args.repoDir,
      'fetch',
      '--quiet',
      '--no-tags',
      ...(shallow ? ['--depth=1'] : []),
      args.remote,
      ...missing,
    ],
    { reject: false, env: args.env },
  );
  if ((fetch.exitCode ?? 1) !== 0) {
    const stderr = (fetch.stderr ?? '').trim();
    return {
      ok: false,
      // A server that refuses a fetch by commit id (`not our ref`) cannot serve
      // a box push from a checkout-less host at all; say which it was.
      error: `could not fetch the push's base commit${missing.length === 1 ? '' : 's'} ${missing.map((s) => s.slice(0, 12)).join(', ')} from the remote (the host fetches them by commit id): ${stderr}`,
      retryable: !isUnretryableFetchError(stderr),
    };
  }
  return { ok: true };
}
