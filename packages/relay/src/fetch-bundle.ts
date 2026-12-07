/**
 * A cloud box's `git fetch`: the box's `refs/remotes/<remote>/*` mirror the
 * host's `refs/remotes/<remote>/*` after the host fetched the remote. The box's
 * own branches are never written.
 *
 * The bundle carries OBJECTS only, thin: what the box lacks, `--not` every tip
 * the box reported. A thin bundle cannot carry the refs too: `bundle create`
 * drops a ref whose tip is excluded and refuses a bundle whose every tip is, so
 * a branch moved onto a commit the box already has would never arrive. The refs
 * are applied in the box afterwards with `update-ref --stdin`: deletes first, in
 * their own transaction, as `git fetch --prune` does, so `feature` giving way to
 * `feature/x` (or back) never clashes.
 *
 * Tags follow `git fetch`'s auto-follow unless `--tags` / `--no-tags` say
 * otherwise; box tags are moved only with `--force` and pruned only with
 * `--prune --prune-tags`.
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

/** How the box's fetch flags change a cloud fetch. */
export interface FetchFlags {
  /** Prune the HOST's view too (the box always mirrors that view). */
  prune: boolean;
  /** With `prune`: delete box tags the host has none of. */
  pruneTags: boolean;
  /** `follow` (git's default), `all` (`--tags`) or `none` (`--no-tags`). */
  tags: 'follow' | 'all' | 'none';
  /** Move a box tag to the host's tag of the same name. */
  force: boolean;
  /** Report what the host would fetch; change nothing in the box. */
  dryRun: boolean;
}

/** Output-only flags: accepted and of no consequence here. */
const OUTPUT_FLAGS = new Set(['--quiet', '-q', '--verbose', '-v', '--progress', '--no-progress']);

/**
 * The box's fetch argv, honoured flag by flag. Anything else is refused rather
 * than dropped: none of it is ever passed to the host's git, and a flag that
 * silently does nothing (a `--dry-run` that moved refs) is worse than an error.
 */
export function parseFetchFlags(args: readonly string[]): FetchFlags | { error: string } {
  const flags: FetchFlags = {
    prune: false,
    pruneTags: false,
    tags: 'follow',
    force: false,
    dryRun: false,
  };
  for (const a of args) {
    if (a === '--prune' || a === '-p') flags.prune = true;
    else if (a === '--prune-tags' || a === '-P') flags.pruneTags = true;
    else if (a === '--tags' || a === '-t') flags.tags = 'all';
    else if (a === '--no-tags' || a === '-n') flags.tags = 'none';
    else if (a === '--force' || a === '-f') flags.force = true;
    else if (a === '--dry-run') flags.dryRun = true;
    else if (OUTPUT_FLAGS.has(a)) continue;
    else {
      return {
        error:
          `git fetch in a cloud box does not support '${a}'. Supported: --prune/-p, --prune-tags, ` +
          `--tags/--no-tags, --force/-f, --dry-run, and --quiet/--verbose/--progress.`,
      };
    }
  }
  return flags;
}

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
  const head = shellQuote(remoteHead(args.remoteName));
  return (
    `cd ${dir} && ${args.git} for-each-ref --format=${shellQuote(REF_FORMAT)} ${ns} refs/tags/ && ` +
    `{ h=$(${args.git} rev-parse --verify --quiet HEAD) && echo "$h HEAD" || true; } && ` +
    `{ s=$(${args.git} symbolic-ref --quiet ${head}) && echo "symref $s" || true; }`
  );
}

/** The `symref <target>` line of a box report: where its remote HEAD points. */
export function parseRemoteHeadTarget(text: string): string | undefined {
  const m = /^symref (\S+)$/m.exec(text);
  return m?.[1];
}

/** Where the host's `refs/remotes/<remote>/HEAD` points (the remote's default branch). */
export async function hostRemoteHeadTarget(
  repoDir: string,
  remoteName: string,
): Promise<string | undefined> {
  const r = await execa(
    realGit(),
    ['-C', repoDir, 'symbolic-ref', '--quiet', remoteHead(remoteName)],
    { reject: false },
  );
  const target = (r.stdout ?? '').trim();
  return r.exitCode === 0 && target ? target : undefined;
}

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
  /** Empty: every tag the remote tips reach (`--tags`). */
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
  /** `update-ref --stdin` deletes, applied first in their own transaction: what the host pruned (and `--prune-tags`). */
  deletes: string[];
  /** `update-ref --stdin` updates for the remote namespace: what moved or is new. */
  updates: string[];
  /** Host tags to create (or, with `--force`, move), each applied only once its object is in the box. */
  tags: (RefLine & { op: 'create' | 'update' })[];
  /** Where the box's remote HEAD should point; undefined leaves it. */
  head?: string;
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
  host: { remote: RefLine[]; tags: RefLine[]; head?: string; allTags?: RefLine[] };
  box: RefLine[];
  boxHead?: string;
  remoteName: string;
  /** Box refs the host's fetch can produce; only those are pruned. Default: all. */
  prunable?: (ref: string) => boolean;
  flags?: Pick<FetchFlags, 'force' | 'prune' | 'pruneTags'>;
}): FetchPlan {
  const ns = `refs/remotes/${args.remoteName}/`;
  const remoteHeadRef = remoteHead(args.remoteName);
  const boxShas = new Set(args.box.map((l) => l.sha));
  const boxRemote = new Map(
    args.box
      .filter((l) => l.ref.startsWith(ns) && l.ref !== remoteHeadRef)
      .map((l) => [l.ref, l.sha]),
  );
  const boxTags = new Map(
    args.box.filter((l) => l.ref.startsWith('refs/tags/')).map((l) => [l.ref, l.sha]),
  );
  const hostRemote = new Map(args.host.remote.map((l) => [l.ref, l.sha]));

  const deletes: string[] = [];
  const updates: string[] = [];
  for (const [ref, sha] of hostRemote) {
    if (boxRemote.get(ref) !== sha) updates.push(`update ${ref} ${sha}`);
  }
  for (const ref of boxRemote.keys()) {
    if (!hostRemote.has(ref) && (args.prunable?.(ref) ?? true)) deletes.push(`delete ${ref}`);
  }
  if (args.flags?.prune && args.flags.pruneTags && args.host.allTags) {
    const hostTagNames = new Set(args.host.allTags.map((t) => t.ref));
    for (const ref of boxTags.keys()) if (!hostTagNames.has(ref)) deletes.push(`delete ${ref}`);
  }
  const tags: FetchPlan['tags'] = [];
  for (const t of args.host.tags) {
    const have = boxTags.get(t.ref);
    if (have === undefined) tags.push({ ...t, op: 'create' });
    else if (have !== t.sha && args.flags?.force) tags.push({ ...t, op: 'update' });
  }
  const required = [...new Set([...hostRemote.values()].filter((s) => !boxShas.has(s)))];
  const tips = [
    ...args.host.remote.filter((l) => !boxShas.has(l.sha)).map((l) => l.ref),
    ...tags.filter((t) => !boxShas.has(t.sha)).map((t) => t.ref),
  ];
  const head =
    args.host.head && hostRemote.has(args.host.head) && args.host.head !== args.boxHead
      ? args.host.head
      : undefined;
  return {
    deletes,
    updates,
    tags,
    ...(head ? { head } : {}),
    required,
    tips,
    boxShas: [...boxShas],
  };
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
  /** Tags `--tags` asks for outside the new history: best-effort, never sinks the bundle above. */
  tagBundle: string;
  required: string;
  deletes: string;
  updates: string;
  tags: string;
  /** The box's bundle-fetch stderr, surfaced when commits are still missing. */
  err: string;
}

/** Where one fetch's files land in the box; `token` keeps concurrent RPCs apart. */
export function boxFetchFiles(token: string): BoxFetchFiles {
  const base = `/tmp/agentbox-rpc-fetch-${token}`;
  return {
    bundle: `${base}.bundle`,
    tagBundle: `${base}.tags.bundle`,
    required: `${base}.required`,
    deletes: `${base}.deletes`,
    updates: `${base}.updates`,
    tags: `${base}.tags`,
    err: `${base}.err`,
  };
}

/** Exit code of the apply script when commits are still missing (their shas on stdout). */
export const MISSING_EXIT = 3;

/**
 * The apply script's first stdout line when commits are still missing. The
 * relay reads it as well as {@link MISSING_EXIT}, so a backend wrapper that
 * loses the exit code cannot turn a shallow box's retry into a failure.
 */
export const MISSING_MARKER = 'agentbox-fetch: missing';

/** Did the apply script report missing commits (by its exit code or its marker line)? */
export function applyReportedMissing(apply: { exitCode: number; stdout: string }): boolean {
  return (
    apply.exitCode === MISSING_EXIT ||
    apply.stdout.split('\n').some((l) => l.trim() === MISSING_MARKER)
  );
}

/**
 * In the box: take the bundles' objects (if any were shipped) without writing a
 * single visible ref, then apply the plan (deletes first, in their own
 * transaction), or exit {@link MISSING_EXIT} printing {@link MISSING_MARKER}
 * and the required commits still missing (a shallow box can lack a thin
 * bundle's prerequisites, or an old tip) with the bundle fetch's own error on
 * stderr. A plan file that was empty is
 * not uploaded; the script creates it.
 */
export function boxApplyScript(args: {
  git: string;
  containerPath: string;
  remoteName: string;
  files: BoxFetchFiles;
  withBundle: boolean;
  withTagBundle: boolean;
  head?: string;
}): string {
  const g = args.git;
  const q = (k: keyof BoxFetchFiles) => shellQuote(args.files[k]);
  const remote = shellQuote(remoteHead(args.remoteName));
  const all = (Object.keys(args.files) as (keyof BoxFetchFiles)[]).map(q).join(' ');
  return [
    'set -e',
    // The objects' temporary refs go whatever happens, a failed transaction
    // included, so they never linger in `git log --all` or keep objects alive.
    `cleanup() { ${g} for-each-ref --format='delete %(refname)' refs/agentbox-fetch/ 2>/dev/null | ${g} update-ref --stdin 2>/dev/null || true; rm -f ${all}; }`,
    'trap cleanup EXIT',
    `cd ${shellQuote(args.containerPath)}`,
    `touch ${q('required')} ${q('deletes')} ${q('updates')} ${q('tags')}`,
    'taken=1',
    ...(args.withBundle
      ? [
          // A failure here (a prerequisite a shallow box lacks) is not fatal:
          // every required commit then counts as missing, for a full retry.
          // Not the objects' presence: a fetch that fails its connectivity
          // check has already written them, history incomplete.
          `${g} fetch --quiet --no-tags ${q('bundle')} '+refs/*:refs/agentbox-fetch/*' >/dev/null 2>${q('err')} || taken=0`,
        ]
      : []),
    ...(args.withTagBundle
      ? [
          `${g} fetch --quiet --no-tags ${q('tagBundle')} '+refs/tags/*:refs/agentbox-fetch/extra-tags/*' >/dev/null 2>&1 || true`,
        ]
      : []),
    `if [ "$taken" = 1 ]; then missing=$(${g} cat-file --batch-check < ${q('required')} | awk '$2 == "missing" { print $1 }'); else missing=$(cat ${q('required')}); fi`,
    // `set +e` before `exit`: several backends run this in a login shell
    // (`bash -lc`), where `exit` first sources ~/.bash_logout. Debian's runs
    // `clear_console`, which fails without a console, and under `set -e` that
    // failure would replace this exit code with 1.
    `if [ -n "$missing" ]; then echo ${shellQuote(MISSING_MARKER)}; printf '%s\\n' "$missing"; cat ${q('err')} >&2 2>/dev/null || true; set +e; exit ${String(MISSING_EXIT)}; fi`,
    `${g} update-ref --stdin < ${q('deletes')}`,
    `{ cat ${q('updates')}; while read -r sha ref op; do if ${g} cat-file -e "$sha^{}" 2>/dev/null; then echo "$op $ref $sha"; fi; done < ${q('tags')}; } | ${g} update-ref --stdin`,
    ...(args.head ? [`${g} symbolic-ref ${remote} ${shellQuote(args.head)}`] : []),
    // A pruned default branch would leave the remote's HEAD pointing nowhere.
    `if ! ${g} rev-parse --quiet --verify ${remote} >/dev/null 2>&1; then ${g} update-ref -d --no-deref ${remote} 2>/dev/null || true; fi`,
  ].join('\n');
}

/** Plan files, one entry per line. */
export function planFiles(plan: FetchPlan): {
  required: string;
  deletes: string;
  updates: string;
  tags: string;
} {
  const lines = (xs: readonly string[]) => (xs.length > 0 ? `${xs.join('\n')}\n` : '');
  return {
    required: lines(plan.required),
    deletes: lines(plan.deletes),
    updates: lines(plan.updates),
    tags: lines(plan.tags.map((t) => `${t.sha} ${t.ref} ${t.op}`)),
  };
}

/** Every host tag (for `--prune-tags`: a box tag absent here is pruned). */
async function listHostTags(repoDir: string): Promise<RefLine[]> {
  const r = await execa(
    realGit(),
    ['-C', repoDir, 'for-each-ref', `--format=${REF_FORMAT}`, 'refs/tags/'],
    { reject: false },
  );
  if ((r.exitCode ?? 1) !== 0) throw new Error(`host git for-each-ref failed: ${r.stderr ?? ''}`);
  return parseRefLines(r.stdout ?? '');
}

/**
 * Mirror the host repo's `refs/remotes/<remote>/*` (already fetched) into the
 * box, shipping only the objects the box lacks. Round 1 is thin; a shallow box
 * that cannot take it, or lacks an old tip, gets round 2: just the still-missing
 * remote refs, without exclusions (the full history of each, once).
 */
export async function boxFetchFromHost(args: {
  backend: CloudBackend;
  handle: CloudHandle;
  repoDir: string;
  containerPath: string;
  remoteName: string;
  /** A scratch repo's fetch maps every remote branch into the namespace. */
  scratch: boolean;
  flags: FetchFlags;
  /** A host temp dir for the bundle and the plan files; its name keys the box-side files. */
  stage: string;
  log?: (line: string) => void;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const { backend, handle, flags } = args;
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
  const remoteTips = remote.map((l) => l.sha);
  const destinations = args.scratch
    ? [`refs/remotes/${args.remoteName}/*`]
    : await hostFetchDestinations(args.repoDir, args.remoteName);
  const followed =
    flags.tags === 'none'
      ? []
      : await listFollowedTags(args.repoDir, remoteTips, boxKnownCommits(box, args.remoteName));
  // `--tags`: every tag the remote tips reach, the ones outside the new history
  // in a bundle of their own, so a tag below a shallow box's boundary costs
  // only itself.
  const followedNames = new Set(followed.map((t) => t.ref));
  const extra =
    flags.tags === 'all'
      ? (await listFollowedTags(args.repoDir, remoteTips, [])).filter(
          (t) => !followedNames.has(t.ref),
        )
      : [];
  const plan = planFetch({
    host: {
      remote,
      tags: [...followed, ...extra],
      head: await hostRemoteHeadTarget(args.repoDir, args.remoteName),
      ...(flags.prune && flags.pruneTags ? { allTags: await listHostTags(args.repoDir) } : {}),
    },
    box,
    boxHead: parseRemoteHeadTarget(report.stdout),
    remoteName: args.remoteName,
    prunable: (ref) => destinationCovers(destinations, ref),
    flags,
  });
  const files = planFiles(plan);
  const inBox = boxFetchFiles(basename(args.stage).replace(/[^A-Za-z0-9_-]/g, ''));
  const local = (name: string) => join(args.stage, `fetch.${name}`);
  const extraNames = new Set(extra.map((t) => t.ref));
  const extraTips = plan.tags.filter((t) => extraNames.has(t.ref)).map((t) => t.ref);
  let tips = plan.tips.filter((t) => !extraNames.has(t));
  let exclude = plan.boxShas;
  let missing: string[] = [];
  let lastErr = '';
  for (const round of [1, 2]) {
    const withBundle = await createFetchBundle({
      repoDir: args.repoDir,
      out: local('bundle'),
      tips,
      exclude,
    });
    const withTagBundle =
      round === 1 &&
      (await createFetchBundle({
        repoDir: args.repoDir,
        out: local('tags.bundle'),
        tips: extraTips,
        exclude: plan.boxShas,
      }));
    if (withBundle) await backend.uploadFile(handle, local('bundle'), inBox.bundle);
    if (withTagBundle) await backend.uploadFile(handle, local('tags.bundle'), inBox.tagBundle);
    // An empty plan file is not uploaded: the script creates it.
    for (const k of ['required', 'deletes', 'updates', 'tags'] as const) {
      if (!files[k]) continue;
      await writeFile(local(k), files[k]);
      await backend.uploadFile(handle, local(k), inBox[k]);
    }
    const apply = await backend.exec(
      handle,
      boxApplyScript({
        git: BOX_REAL_GIT,
        containerPath: args.containerPath,
        remoteName: args.remoteName,
        files: inBox,
        withBundle,
        withTagBundle,
        ...(plan.head ? { head: plan.head } : {}),
      }),
    );
    if (apply.exitCode === 0) {
      return { exitCode: 0, stdout: summarize(plan), stderr: '' };
    }
    if (!applyReportedMissing(apply)) {
      return {
        exitCode: apply.exitCode,
        stdout: apply.stdout,
        stderr: `applying the fetch in the box failed: ${apply.stderr || apply.stdout}`,
      };
    }
    missing = parseShaList(apply.stdout);
    lastErr = apply.stderr.trim();
    if (round === 1) {
      args.log?.(
        `git.fetch: the box could not take the thin bundle (${String(missing.length)} commits missing${lastErr ? `: ${lastErr}` : ''}); sending them in full`,
      );
    }
    const missingSet = new Set(missing);
    tips = remote.filter((l) => missingSet.has(l.sha)).map((l) => l.ref);
    exclude = [];
  }
  return {
    exitCode: 1,
    stdout: '',
    stderr:
      `the box still lacks ${String(missing.length)} commit(s) after a full bundle: ${missing.slice(0, 5).join(' ')}\n` +
      (lastErr ? `the box's git said: ${lastErr}\n` : ''),
  };
}

/** What changed, in the shape `git fetch` prints it, for the box's terminal. */
function summarize(plan: FetchPlan): string {
  const lines = [...plan.deletes, ...plan.updates].map((u) => {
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
