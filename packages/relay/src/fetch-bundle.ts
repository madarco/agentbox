/**
 * A cloud box's `git fetch`: the box's `refs/remotes/<remote>/*` mirror the
 * host's `refs/remotes/<remote>/*` after the host fetched the remote. The box's
 * own branches are never written.
 *
 * The bundle carries OBJECTS only, thin: what the box lacks, `--not` every tip
 * the box reported. A thin bundle cannot carry the refs too: `bundle create`
 * drops a ref whose tip is excluded and refuses a bundle whose every tip is, so
 * a branch moved onto a commit the box already has would never arrive. The refs
 * are applied in the box afterwards in one `update-ref --stdin` transaction.
 *
 * Tags follow `git fetch`'s auto-follow: a tag the box lacks is created when its
 * object is in the box after the fetch; box tags are never moved or pruned.
 */
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { BOX_REAL_GIT, realGit, type CloudBackend, type CloudHandle } from '@agentbox/core';
import { execa } from 'execa';

export interface RefLine {
  sha: string;
  ref: string;
}

/** `<sha> <refname>` lines (for-each-ref's format below); anything else is skipped. */
export function parseRefLines(text: string): RefLine[] {
  const out: RefLine[] = [];
  for (const line of text.split('\n')) {
    const m = /^([0-9a-f]{40,64}) (\S+)$/.exec(line.trim());
    if (m) out.push({ sha: m[1]!, ref: m[2]! });
  }
  return out;
}

const REF_FORMAT = '%(objectname) %(refname)';

/**
 * In the box: its remote-tracking refs and tags, and `HEAD` (whose history is
 * the best exclusion for the thin bundle). Read-only.
 */
export function boxRefReportCommand(args: {
  git: string;
  containerPath: string;
  remoteName: string;
}): string {
  const dir = shellQuote(args.containerPath);
  const ns = shellQuote(`refs/remotes/${args.remoteName}/`);
  return (
    `cd ${dir} && ${args.git} for-each-ref --format=${shellQuote(REF_FORMAT)} ${ns} refs/tags/ && ` +
    `{ h=$(${args.git} rev-parse --verify --quiet HEAD) && echo "$h HEAD" || true; }`
  );
}

/** The host's view of the remote, after its fetch: remote-tracking refs (no HEAD) and tags. */
/** The host's view of the remote, after its fetch: its remote-tracking refs, without HEAD. */
export async function listHostRemoteRefs(repoDir: string, remoteName: string): Promise<RefLine[]> {
  const r = await execa(
    realGit(),
    ['-C', repoDir, 'for-each-ref', `--format=${REF_FORMAT}`, `refs/remotes/${remoteName}/`],
    { reject: false },
  );
  if ((r.exitCode ?? 1) !== 0) throw new Error(`host git for-each-ref failed: ${r.stderr ?? ''}`);
  return parseRefLines(r.stdout ?? '').filter((l) => l.ref !== remoteHead(remoteName));
}

/**
 * `git fetch`'s tag auto-follow: the host tags whose target is in the NEW
 * history, reachable from a remote tip but from nothing the box holds. Their
 * objects then ride in the bundle with no prerequisite of their own, so an old
 * tag below a shallow box's boundary can never sink the fetch, and a tag only
 * on a host-local branch never reaches the box.
 */
export async function listFollowedTags(
  repoDir: string,
  remoteTips: readonly string[],
  boxKnown: readonly string[],
): Promise<RefLine[]> {
  if (remoteTips.length === 0) return [];
  const known = await presentShas(repoDir, boxKnown);
  const r = await execa(
    realGit(),
    [
      '-C',
      repoDir,
      'for-each-ref',
      `--format=${REF_FORMAT}`,
      ...[...new Set(remoteTips)].map((t) => `--merged=${t}`),
      ...known.map((k) => `--no-merged=${k}`),
      'refs/tags/',
    ],
    { reject: false },
  );
  if ((r.exitCode ?? 1) !== 0) throw new Error(`host git for-each-ref failed: ${r.stderr ?? ''}`);
  return parseRefLines(r.stdout ?? '');
}

/**
 * Where the host's fetch writes, as refspec destinations: a box ref outside
 * them is one the host's view can never hold (a single-branch clone, a custom
 * refspec), so its absence there says nothing and it is not pruned.
 */
export async function hostFetchDestinations(
  repoDir: string,
  remoteName: string,
): Promise<string[]> {
  const r = await execa(
    realGit(),
    ['-C', repoDir, 'config', '--get-all', `remote.${remoteName}.fetch`],
    { reject: false },
  );
  return (r.stdout ?? '')
    .split('\n')
    .map((l) => l.trim().replace(/^\+/, ''))
    .filter((l) => l && !l.startsWith('^'))
    .map((l) => l.slice(l.indexOf(':') + 1))
    .filter(Boolean);
}

/** Does a refspec destination (`refs/remotes/origin/*`, or an exact ref) cover `ref`? */
export function destinationCovers(destinations: readonly string[], ref: string): boolean {
  return destinations.some((d) => {
    const star = d.indexOf('*');
    if (star === -1) return d === ref;
    const pre = d.slice(0, star);
    const post = d.slice(star + 1);
    return ref.length >= pre.length + post.length && ref.startsWith(pre) && ref.endsWith(post);
  });
}

function remoteHead(remoteName: string): string {
  return `refs/remotes/${remoteName}/HEAD`;
}

export interface FetchPlan {
  /** `update-ref --stdin` lines for the remote namespace: update what moved, delete what the host pruned. */
  updates: string[];
  /** Followed host tags the box has no tag of that name for. */
  tags: RefLine[];
  /** Commits the box must hold for `updates` to apply. */
  required: string[];
  /** Refnames whose objects the box may lack: the thin bundle's tips. */
  tips: string[];
  /** Every sha the box reported: the thin bundle's exclusions (filtered to what the host has). */
  boxShas: string[];
}

/** The box's remote-tracking tips and HEAD: what auto-follow measures "new" against. */
export function boxKnownCommits(box: readonly RefLine[], remoteName: string): string[] {
  const ns = `refs/remotes/${remoteName}/`;
  return [
    ...new Set(box.filter((l) => l.ref === 'HEAD' || l.ref.startsWith(ns)).map((l) => l.sha)),
  ];
}

/** Pure: what a fetch must change in the box. `refs/remotes/<remote>/HEAD` and `refs/heads/*` are never touched. */
export function planFetch(args: {
  host: { remote: RefLine[]; tags: RefLine[] };
  box: RefLine[];
  remoteName: string;
  /** Box refs the host's fetch can produce; only those are pruned. Default: all. */
  prunable?: (ref: string) => boolean;
}): FetchPlan {
  const ns = `refs/remotes/${args.remoteName}/`;
  const head = remoteHead(args.remoteName);
  const boxShas = new Set(args.box.map((l) => l.sha));
  const boxRemote = new Map(
    args.box.filter((l) => l.ref.startsWith(ns) && l.ref !== head).map((l) => [l.ref, l.sha]),
  );
  const boxTagNames = new Set(
    args.box.filter((l) => l.ref.startsWith('refs/tags/')).map((l) => l.ref),
  );
  const hostRemote = new Map(args.host.remote.map((l) => [l.ref, l.sha]));

  const updates: string[] = [];
  for (const [ref, sha] of hostRemote) {
    if (boxRemote.get(ref) !== sha) updates.push(`update ${ref} ${sha}`);
  }
  for (const ref of boxRemote.keys()) {
    if (!hostRemote.has(ref) && (args.prunable?.(ref) ?? true)) updates.push(`delete ${ref}`);
  }
  const tags = args.host.tags.filter((t) => !boxTagNames.has(t.ref));
  const required = [...new Set([...hostRemote.values()].filter((s) => !boxShas.has(s)))];
  const tips = [
    ...args.host.remote.filter((l) => !boxShas.has(l.sha)).map((l) => l.ref),
    ...tags.filter((t) => !boxShas.has(t.sha)).map((t) => t.ref),
  ];
  return { updates, tags, required, tips, boxShas: [...boxShas] };
}

/**
 * `git bundle create` from refnames and `^<sha>` exclusions (only those the
 * host has, else the bundle fails). `false` when every tip is excluded: there
 * is nothing to ship, which `bundle create` reports as an error.
 */
export async function createFetchBundle(args: {
  repoDir: string;
  out: string;
  tips: readonly string[];
  exclude: readonly string[];
}): Promise<boolean> {
  if (args.tips.length === 0) return false;
  const exclude = await presentShas(args.repoDir, args.exclude);
  const input = [...args.tips, ...exclude.map((s) => `^${s}`)].join('\n') + '\n';
  const r = await execa(realGit(), ['-C', args.repoDir, 'bundle', 'create', args.out, '--stdin'], {
    reject: false,
    input,
  });
  if ((r.exitCode ?? 1) === 0) return true;
  if (/empty bundle/i.test(r.stderr ?? '')) return false;
  throw new Error(`host git bundle create failed: ${r.stderr ?? ''}`);
}

async function presentShas(repoDir: string, shas: readonly string[]): Promise<string[]> {
  if (shas.length === 0) return [];
  const r = await execa(realGit(), ['-C', repoDir, 'cat-file', '--batch-check=%(objectname)'], {
    reject: false,
    input: shas.join('\n') + '\n',
  });
  return parseShaList(r.stdout ?? '');
}

/** One sha per line; a `<sha> missing` line (cat-file's) is skipped. */
export function parseShaList(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[0-9a-f]{40,64}$/.test(l));
}

export interface BoxFetchFiles {
  bundle: string;
  required: string;
  updates: string;
  tags: string;
}

/** Where one fetch's files land in the box; `token` keeps concurrent RPCs apart. */
export function boxFetchFiles(token: string): BoxFetchFiles {
  const base = `/tmp/agentbox-rpc-fetch-${token}`;
  return {
    bundle: `${base}.bundle`,
    required: `${base}.required`,
    updates: `${base}.updates`,
    tags: `${base}.tags`,
  };
}

/** Exit code of the apply script when commits are still missing (their shas on stdout). */
export const MISSING_EXIT = 3;

/**
 * In the box: take the bundle's objects (if one was shipped) without writing a
 * single visible ref, then apply the plan in one transaction, or exit
 * {@link MISSING_EXIT} listing the required commits that are still missing (a
 * shallow box can lack a thin bundle's prerequisites, or an old tip).
 */
export function boxApplyScript(args: {
  git: string;
  containerPath: string;
  remoteName: string;
  files: BoxFetchFiles;
  withBundle: boolean;
}): string {
  const g = args.git;
  const f = {
    bundle: shellQuote(args.files.bundle),
    required: shellQuote(args.files.required),
    updates: shellQuote(args.files.updates),
    tags: shellQuote(args.files.tags),
  };
  const head = shellQuote(remoteHead(args.remoteName));
  return [
    'set -e',
    // The objects' temporary refs go whatever happens, a failed transaction
    // included, so they never linger in `git log --all` or keep objects alive.
    `cleanup() { ${g} for-each-ref --format='delete %(refname)' refs/agentbox-fetch/ 2>/dev/null | ${g} update-ref --stdin 2>/dev/null || true; rm -f ${f.bundle} ${f.required} ${f.updates} ${f.tags}; }`,
    'trap cleanup EXIT',
    `cd ${shellQuote(args.containerPath)}`,
    ...(args.withBundle
      ? [
          // A failure here (a prerequisite a shallow box lacks) is not fatal:
          // the check below names what is still missing for a fuller retry.
          `${g} fetch --quiet --no-tags --no-write-fetch-head ${f.bundle} '+refs/*:refs/agentbox-fetch/*' >/dev/null 2>&1 || echo 'thin bundle not taken' >&2`,
        ]
      : []),
    `missing=$(${g} cat-file --batch-check < ${f.required} | awk '$2 == "missing" { print $1 }')`,
    `if [ -n "$missing" ]; then printf '%s\\n' "$missing"; exit ${String(MISSING_EXIT)}; fi`,
    `{ cat ${f.updates}; while read -r sha ref; do if ${g} cat-file -e "$sha" 2>/dev/null; then echo "create $ref $sha"; fi; done < ${f.tags}; } | ${g} update-ref --stdin`,
    // A pruned default branch would leave the remote's HEAD pointing nowhere.
    `if ! ${g} rev-parse --quiet --verify ${head} >/dev/null 2>&1; then ${g} update-ref -d --no-deref ${head} 2>/dev/null || true; fi`,
  ].join('\n');
}

/** Plan files, one entry per line. */
export function planFiles(plan: FetchPlan): { required: string; updates: string; tags: string } {
  const lines = (xs: readonly string[]) => (xs.length > 0 ? `${xs.join('\n')}\n` : '');
  return {
    required: lines(plan.required),
    updates: lines(plan.updates),
    tags: lines(plan.tags.map((t) => `${t.sha} ${t.ref}`)),
  };
}

/**
 * Mirror the host repo's `refs/remotes/<remote>/*` (already fetched) into the
 * box, shipping only the objects the box lacks. Round 1 is thin; a shallow box
 * that cannot take it, or lacks an old tip, gets round 2: just the still-missing
 * remote refs, without exclusions.
 */
export async function boxFetchFromHost(args: {
  backend: CloudBackend;
  handle: CloudHandle;
  repoDir: string;
  containerPath: string;
  remoteName: string;
  /** A scratch repo's fetch maps every remote branch into the namespace. */
  scratch: boolean;
  /** A host temp dir for the bundle and the plan files; its name keys the box-side files. */
  stage: string;
  log?: (line: string) => void;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const { backend, handle } = args;
  const report = await backend.exec(
    handle,
    boxRefReportCommand({
      git: BOX_REAL_GIT,
      containerPath: args.containerPath,
      remoteName: args.remoteName,
    }),
  );
  if (report.exitCode !== 0) {
    return {
      exitCode: report.exitCode,
      stdout: '',
      stderr: `reading the box's refs failed: ${report.stderr || report.stdout}`,
    };
  }
  const box = parseRefLines(report.stdout);
  const remote = await listHostRemoteRefs(args.repoDir, args.remoteName);
  const destinations = args.scratch
    ? [`refs/remotes/${args.remoteName}/*`]
    : await hostFetchDestinations(args.repoDir, args.remoteName);
  const plan = planFetch({
    host: {
      remote,
      tags: await listFollowedTags(
        args.repoDir,
        remote.map((l) => l.sha),
        boxKnownCommits(box, args.remoteName),
      ),
    },
    box,
    remoteName: args.remoteName,
    prunable: (ref) => destinationCovers(destinations, ref),
  });
  const files = planFiles(plan);
  const inBox = boxFetchFiles(basename(args.stage).replace(/[^A-Za-z0-9_-]/g, ''));
  const local = {
    bundle: join(args.stage, 'fetch.bundle'),
    required: join(args.stage, 'fetch.required'),
    updates: join(args.stage, 'fetch.updates'),
    tags: join(args.stage, 'fetch.tags'),
  };
  let tips = plan.tips;
  let exclude = plan.boxShas;
  let missing: string[] = [];
  for (const round of [1, 2]) {
    const withBundle = await createFetchBundle({
      repoDir: args.repoDir,
      out: local.bundle,
      tips,
      exclude,
    });
    await writeFile(local.required, files.required);
    await writeFile(local.updates, files.updates);
    await writeFile(local.tags, files.tags);
    if (withBundle) await backend.uploadFile(handle, local.bundle, inBox.bundle);
    await backend.uploadFile(handle, local.required, inBox.required);
    await backend.uploadFile(handle, local.updates, inBox.updates);
    await backend.uploadFile(handle, local.tags, inBox.tags);
    const apply = await backend.exec(
      handle,
      boxApplyScript({
        git: BOX_REAL_GIT,
        containerPath: args.containerPath,
        remoteName: args.remoteName,
        files: inBox,
        withBundle,
      }),
    );
    if (apply.exitCode === 0) {
      return { exitCode: 0, stdout: summarize(plan), stderr: '' };
    }
    if (apply.exitCode !== MISSING_EXIT) {
      return {
        exitCode: apply.exitCode,
        stdout: apply.stdout,
        stderr: `applying the fetch in the box failed: ${apply.stderr || apply.stdout}`,
      };
    }
    missing = parseShaList(apply.stdout);
    if (round === 1) {
      args.log?.(
        `git.fetch: the box could not take the thin bundle (${String(missing.length)} commits missing); sending them in full`,
      );
    }
    const missingSet = new Set(missing);
    tips = remote.filter((l) => missingSet.has(l.sha)).map((l) => l.ref);
    exclude = [];
  }
  return {
    exitCode: 1,
    stdout: '',
    stderr: `the box still lacks ${String(missing.length)} commit(s) after a full bundle: ${missing.slice(0, 5).join(' ')}\n`,
  };
}

/** What changed, in the shape `git fetch` prints it, for the box's terminal. */
function summarize(plan: FetchPlan): string {
  const lines = plan.updates.map((u) => {
    const [op, ref] = u.split(' ');
    return op === 'delete' ? ` - [deleted]  ${ref ?? ''}` : ` * ${ref ?? ''}`;
  });
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function shellQuote(arg: string): string {
  if (arg.length === 0) return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}
