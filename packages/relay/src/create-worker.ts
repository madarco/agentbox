import {
  ALL_ORGANIZATIONS,
  ownerStampOf,
  type BoxOwnerStamp,
  type TenantScope,
  classifyLifecycleError,
  createStepClock,
  type LifecycleStep,
} from '@agentbox/core';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sshHostOfRemote } from '@agentbox/config';
import {
  activeGitAccountsFile,
  gitAccountForRemote,
  gitAccountPinEnv,
  remoteHostOwner,
} from './git-accounts.js';
import { parseGitRemote } from './git-pat.js';
import type { CreateJobRepo, CreateJobRequest, CreateJobResult, Store } from './store/store.js';

/**
 * A resolved `carry:` entry, spelled structurally so the relay core stays free
 * of a dependency on @agentbox/core's `ResolvedCarryEntry`. The provider on the
 * other end takes the real type; this is only a pass-through.
 */
export interface CarryEntryLike {
  rawSrc: string;
  rawDest: string;
  absSrc: string;
  absDest: string;
  kind: 'file' | 'dir';
  optional: boolean;
  mode?: number;
  user?: number;
  exclude?: string[];
  replaceEnvs?: boolean;
  replace?: unknown[];
  symlinkInfo?: 'safe' | 'outside-home';
}

/**
 * The actual box-creation step, injected by the deploy target. On a self-host
 * worker / Vercel cron this provisions a cloud box and seeds its workspace by
 * cloning `request.repoUrl` with a leased GitHub-App token (origin-clone — no
 * host bundle). Kept injectable so the worker loop is unit-testable without a
 * live cloud, and so the heavy provider wiring lives outside the relay core.
 */
export type CreateBoxFn = (
  request: CreateJobRequest,
  jobId: string,
  /** A create step began (`CreateBoxRequest.onStep`); the drain owns the clock. */
  onStep?: (step: LifecycleStep) => void,
  /** The organization and team the job was enqueued for; the box registers there. */
  tenant?: TenantScope,
  /** Whose box it is and who asked (the job's stamp); the box registers with it. */
  owner?: BoxOwnerStamp,
) => Promise<{ boxId: string; agentStartError?: string; warnings?: string[] }>;

/**
 * Side-effecting steps a {@link makeControlPlaneCreateBox} needs, all injected
 * so the orchestration is unit-testable without a cloud or GitHub. The worker
 * (laptop `hub worker`, or the resident hub worker) clones the repo
 * LOCALLY with a leased GitHub-App token and hands the fresh checkout to the
 * normal, tested `provider.create()` as the workspace — origin-clone seeding
 * without touching the host-coupled create flow.
 */
export interface CreateBoxDeps {
  /**
   * Refuse a request before anything is leased or cloned (the hub resolves the
   * box's accounts here: one it cannot seed fails the job at no cost). What it
   * returns reaches {@link CreateBoxDeps.createBox} as `preflight`, so the work
   * is done once.
   */
  preflight?(
    request: CreateJobRequest,
    job?: { tenant?: TenantScope; owner?: BoxOwnerStamp },
  ): Promise<unknown>;
  /** Mint an authed HTTPS remote URL for the repo (App lease → x-access-token URL). */
  leaseRemoteUrl(repoUrl: string): Promise<string>;
  /**
   * Clone `authedUrl` into `dest` (checking out `branch` when given), then scrub
   * the remote back to the bare `repoUrl`.
   */
  cloneRepo(authedUrl: string, repoUrl: string, dest: string, branch?: string): Promise<void>;
  /**
   * Provision the cloud box from the local checkout. Returns the new box id, and
   * `agentStartError` when the box was created but starting the agent in-box
   * failed (a background `-i` run) — the caller fails the job WITH the box id so
   * the box is preserved for adopt/attach.
   */
  createBox(opts: {
    /** What {@link CreateBoxDeps.preflight} returned for this request. */
    preflight?: unknown;
    workspacePath: string;
    name: string | undefined;
    /** Approved `carry:` entries, staged locally by {@link CreateBoxDeps.fetchSeedMaterial}. */
    carry?: CarryEntryLike[];
    /**
     * The repo this checkout came from. `workspacePath` is a per-job temp clone
     * the worker deletes on the way out, so it is the only durable identity the
     * box has — used to name the box after the repo rather than after that
     * directory.
     */
    repoUrl: string;
    /** The requester's alias-expanded repo key (CreateJobRequest.repoKey). */
    repoKey?: string;
    /** The PC the box is built for (CreateJobRequest.requester). */
    requester?: { machineId: string; label?: string; folder?: string };
    /** The project's folder inside the repo (CreateJobRequest.projectSubdir). */
    projectSubdir?: string;
    /** A several-repo create: `workspacePath` holds one clone per entry (CreateJobRequest.repos). */
    repos?: CreateJobRepo[];
    /** The multi-repo project the box belongs to (CreateJobRequest.projectId). */
    projectId?: string;
    /** `repos` is a subset of the project's (CreateJobRequest.projectSubset). */
    projectSubset?: true;
    provider: string;
    /**
     * Agent the box is being created for. Registered on the control plane so a
     * PC adopting this box knows which agent to relaunch. When `prompt` is set
     * the worker also STARTS this agent detached in the box.
     */
    agent?: string;
    /** Seed prompt for a background `-i` run — present ⇒ start the agent in-box. */
    prompt?: string;
    /** Fully-processed agent args (post-`--`, incl. skip-permissions). */
    agentArgs?: string[];
    /** Start the agent in-box even with no `prompt` (a hub web-UI create). */
    startAgent?: boolean;
    /** Box-shaping flags the CLI resolved (snapshot/image/withEnv/...); see CreateJobRequestOpts. */
    opts?: CreateJobRequest['opts'];
    /** The organization and team the box registers under. */
    tenant?: TenantScope;
    /** Whose box it is and who asked (`BoxOwnerStamp`); recorded and registered. */
    owner?: BoxOwnerStamp;
    onLog?: (line: string) => void;
    /** Pass to `provider.create` as `onStep`, and mark the agent start with it. */
    onStep?: (step: LifecycleStep) => void;
  }): Promise<{ id: string; agentStartError?: string; warnings?: string[] }>;
  /** Make a per-job temp dir path. */
  tmpDir(jobId: string): string;
  /** Remove the temp checkout (best-effort). */
  cleanup(dir: string): Promise<void>;
  /**
   * Overlay the project's custody seed material (untracked files + env/secrets
   * a PC pushed) onto the fresh checkout at `dest`. A clone can only ever carry
   * committed state, so without this a hub-created box is missing exactly the
   * local files that make the project runnable.
   *
   * Optional and best-effort: a worker with no custody store (or a project that
   * was never pushed) simply creates the box from the bare clone, as before.
   * Returns what it applied, for the job log.
   */
  fetchSeedMaterial?(
    repoUrl: string,
    dest: string,
    repoKey?: string,
    /** Where approved `carry:` entries are staged (default `${dest}.carry`): never inside the workspace. */
    carryStageDir?: string,
    /** The job's organization: its project seeds are filed under it (default organization: unprefixed). */
    tenant?: TenantScope,
  ): Promise<{
    files: number;
    capturedAt?: string;
    repoHeadSha?: string;
    /**
     * Approved `carry:` entries staged on this machine, with `absSrc` pointing
     * at the staging dir. Passed straight to {@link CreateBoxDeps.createBox} so
     * the provider applies them exactly as it does for a local create.
     */
    carry?: CarryEntryLike[];
  } | null>;
  /**
   * The stored `agentbox.yaml` of a multi-repo project (docs/plans/multi-repo-plan.md
   * §4.4), written to the workspace's top after the clones. Null: the project has
   * none (or the job names no project).
   */
  projectConfig?(projectId: string, tenant: TenantScope | undefined): Promise<string | null>;
  /**
   * The extra repos a single-repo job's cloned primary lists in its committed
   * `agentbox.yaml` (`repos:`, multi-repo plan §4.1), checked against the
   * clone at `dir`; undefined when it lists none. Throws on a malformed or
   * unsafe list. Absent: a committed `repos:` is not read (the box gets the
   * primary alone, as before).
   */
  committedRepos?(dir: string, repoUrl: string): Promise<CreateJobRepo[] | undefined>;
  /** `url` is already a repo of a project `tenant` can see (no approval needed). */
  knownRepo?(url: string, tenant: TenantScope | undefined): Promise<boolean>;
  /**
   * Ask a human to approve cloning `urls`, named by the committed file of
   * `repoUrl`. Resolves false when denied or expired.
   */
  approveRepos?(args: {
    jobId: string;
    repoUrl: string;
    urls: string[];
    tenant: TenantScope | undefined;
    log: (line: string) => void;
  }): Promise<boolean>;
  log?: (line: string) => void;
  /**
   * Per-job logger, preferred over {@link log} when present. The hub web UI
   * streams a create's progress from a per-job log file, so a job driven from
   * there needs its lines addressable by job id rather than interleaved into one
   * worker-wide log.
   */
  logFor?(jobId: string): (line: string) => void;
}

/** Runs `git <args>` with optional extra env + timeout; rejects on non-zero. */
export type CloneRepoRunGit = (
  args: string[],
  env?: Record<string, string>,
  timeoutMs?: number,
) => Promise<void>;

/** The GitHub/GitLab-convention LFS API endpoint for a clone URL: `<repo>.git/info/lfs`. */
function lfsEndpointFor(cloneUrl: string): string {
  return `${cloneUrl.replace(/\.git$/, '')}.git/info/lfs`;
}

/**
 * Clone `authedUrl` into `dest` robustly against **git-LFS**. A worker (control
 * box / laptop) clones with a leased token, and LFS reuses that token over HTTPS
 * (the standard CI path — verified). But the worker's git environment can resolve
 * an *SSH* LFS batch endpoint — e.g. a `git@github.com: insteadOf` rewrite (the
 * git-identity seeding configures such rewrites) makes git-lfs try SSH — and then
 * it hard-fails the create at the smudge step (`ssh_askpass ... Host key
 * verification failed`). To make the LFS fetch deterministic over HTTPS:
 *  1. clone with `GIT_LFS_SKIP_SMUDGE=1` — the checkout comes down with LFS
 *     **pointer files**, so the clone can't fail on LFS transport at all;
 *  2. `git lfs pull` with `lfs.url` FORCED to the authed HTTPS endpoint — the
 *     embedded `x-access-token:<token>@` userinfo both authenticates the fetch
 *     AND dodges an `https://github.com/ → ssh` insteadOf rewrite (that prefix no
 *     longer matches once the userinfo is present), so the real bytes come down
 *     over HTTPS. Best-effort + non-interactive + timed: a token that genuinely
 *     can't read LFS is left as pointers with a log line, not a failed create;
 *  3. scrub the leased token from `origin` (leave the box on the bare repo URL).
 *
 * Shared by both worker impls (`apps/hub` resident worker, `apps/cli control-plane
 * worker`) via an injected git-runner so it stays runtime-agnostic.
 */
export async function cloneRepoWithLfs(
  runGit: CloneRepoRunGit,
  authedUrl: string,
  repoUrl: string,
  dest: string,
  branch?: string,
  log: (line: string) => void = () => {},
): Promise<void> {
  // The repo's GitHub account, when the hub has one for its owner
  // (docs/hub-git-accounts-plan.md); `{}` otherwise. The clone and the LFS pull
  // are the hub's own spawns, so the request's URL is the one to trust.
  const pin = gitAccountPinEnv(repoUrl);
  await runGit(
    branch ? ['clone', '--branch', branch, authedUrl, dest] : ['clone', authedUrl, dest],
    {
      GIT_LFS_SKIP_SMUDGE: '1',
      ...pin,
    },
  );
  // Fetch the real LFS bytes over the forced HTTPS endpoint (best-effort). A repo
  // with no LFS makes this a fast no-op. `-c lfs.url` overrides remote/insteadOf
  // resolution; the token is passed on the argv (ephemeral), never written to the
  // box's config — origin is scrubbed to the bare URL below regardless.
  try {
    await runGit(
      ['-C', dest, '-c', `lfs.url=${lfsEndpointFor(authedUrl)}`, 'lfs', 'pull'],
      {
        GIT_TERMINAL_PROMPT: '0',
        GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=no',
        ...pin,
      },
      120_000,
    );
  } catch (err) {
    log(
      `git-lfs objects left as pointers (fetch failed): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  await runGit(['-C', dest, 'remote', 'set-url', 'origin', repoUrl]);
}

/**
 * The error for a hub clone (or token lease) that failed on a remote whose PC
 * spells it with an `~/.ssh/config` alias, else null.
 *
 * The PC expanded the alias (`repoUrl`), so the hub reached the real host, but
 * with ITS credential: an alias exists to pick another key, so a repo only that
 * key reaches is exactly what fails here. Say so, by name, before any box is
 * built, instead of a bare git error. A request without the as-written form
 * (an older CLI, a hub-local folder) whose host did not resolve gets the same
 * advice as a guess. See docs/ssh-alias-remotes-plan.md.
 */
export function aliasCloneError(
  request: Pick<CreateJobRequest, 'repoUrl' | 'repoUrlAsWritten'>,
  err: unknown,
): Error | null {
  const cause = (err instanceof Error ? err.message : String(err)).trim();
  const reason = gitFailureReason(cause);
  const workaround =
    'Create the box from your PC instead, where git uses your ssh config: `agentbox create --local` ' +
    '(or set `cloud.viaHub: false` for this project).';
  const asWritten = request.repoUrlAsWritten;
  const accessFailure = ACCESS_FAILURE.test(cause) && !/remote branch .* not found/i.test(cause);
  // On a hub that holds per-owner GitHub accounts, the fix that keeps the hub
  // path: give the owner's account to the hub (docs/hub-git-accounts-plan.md).
  const ho = remoteHostOwner(request.repoUrl);
  const hostFlag = ho && ho.host !== 'github.com' ? ` --host ${ho.host}` : '';
  const existing = gitAccountForRemote(request.repoUrl);
  const accountFix =
    !ho || !activeGitAccountsFile()
      ? ''
      : existing
        ? `Repos of \`${ho.owner}\` already use the hub's account @${existing.login}, which cannot read this one: ` +
          `give @${existing.login} access to it, or sign in with the account that can: ` +
          `\`agentbox hub git-account add --owner ${ho.owner}${hostFlag} --replace\`. `
        : `To let the control box reach repos of \`${ho.owner}\`, add the GitHub account that can read them: ` +
          `\`agentbox hub git-account add --owner ${ho.owner}${hostFlag}\`. `;
  // Only an access failure is the alias's doing; a missing branch or a network
  // error keeps its own message.
  if (asWritten && asWritten !== request.repoUrl && accessFailure) {
    const alias = sshHostOfRemote(asWritten) ?? asWritten;
    const host = sshHostOfRemote(request.repoUrl) ?? request.repoUrl;
    return new Error(
      `the control box could not clone ${request.repoUrl}: ${reason}\n` +
        `Your origin ${asWritten} uses the ssh alias \`${alias}\` (${host}), which picks a different ` +
        `ssh key on your PC. The control box reaches ${host} with its own credential, which most ` +
        `likely cannot read this repo. ${accountFix}${workaround}`,
      { cause: err },
    );
  }
  if (accessFailure && accountFix) {
    return new Error(
      `the control box could not clone ${request.repoUrl}: ${reason}\n` +
        (existing
          ? ''
          : `Its GitHub credential for ${ho!.host} most likely cannot read repos of \`${ho!.owner}\`. `) +
        `${accountFix}${workaround}`,
      { cause: err },
    );
  }
  if (/could not resolve host/i.test(cause)) {
    let host: string | undefined;
    try {
      host = parseGitRemote(request.repoUrl).host;
    } catch {
      host = undefined;
    }
    if (host) {
      return new Error(
        `the control box could not clone ${request.repoUrl}: ${reason}\n` +
          `\`${host}\` does not resolve here. If it is an ~/.ssh/config alias, only your PC can resolve it. ` +
          `Create from your PC with an up-to-date agentbox (it expands the alias), or: ${workaround}`,
        { cause: err },
      );
    }
  }
  return null;
}

/** git/GitHub answers that mean "this credential cannot reach the repo". */
const ACCESS_FAILURE =
  /repository not found|not found|permission denied|authentication failed|could not read username|terminal prompts disabled|\b40[13]\b|not installed|not accessible|access denied|does not exist or you do not have/i;

/**
 * The line of a failed git command worth showing: git's own `fatal:` /
 * `remote:` / `error:` line when there is one (the first line of an exec error
 * is just the command), with any credential in a URL masked.
 */
function gitFailureReason(message: string): string {
  const lines = message
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const said = lines.filter((l) => /^(fatal|error|remote):/i.test(l));
  const line = said.length > 0 ? said.join(' ') : (lines[0] ?? message);
  return line.replace(/(\/\/)[^/@\s]+@/g, '$1***@');
}

/**
 * A repo's `carry:` entry, moved under its folder in a folder of clones: the
 * repo's own agentbox.yaml says `/workspace/...` meaning its root, which is now
 * `/workspace/<path>`. Anything outside `/workspace` (home, /etc) stays put.
 */
export function carryIntoRepo<T extends { absDest: string }>(entry: T, path: string): T {
  if (!path) return entry;
  const d = entry.absDest;
  if (d !== '/workspace' && !d.startsWith('/workspace/')) return entry;
  return { ...entry, absDest: `/workspace/${path}${d.slice('/workspace'.length)}` };
}

/** One clone the worker makes for a job. */
export interface ClonePlanEntry {
  url: string;
  /** Where it lands on the worker: the job dir, or `<job dir>/<path>`. */
  dest: string;
  /** Its folder under `/workspace`; empty for the single repo at the root. */
  path: string;
  /** Branch or tag to check out (default: the remote HEAD). */
  ref?: string;
  /** Where its approved `carry:` entries are staged, outside the workspace. */
  carryStageDir: string;
}

/**
 * The clones a job needs, in order (primary first). A single-repo job clones
 * `repoUrl` into the job dir; a several-repo job clones each entry into
 * `<dir>/<path>`, which makes the job dir a folder of clones, the layout the
 * cloud seed already handles (docs/plans/multi-repo-plan.md §3.2).
 */
export function clonePlan(
  request: Pick<CreateJobRequest, 'repoUrl' | 'repos' | 'branch' | 'opts'>,
  dir: string,
): ClonePlanEntry[] {
  // `useBranch` reuses an existing branch instead of forking a new one, so the
  // clone must actually HAVE that ref: the box is seeded from this tree, and a
  // clone of the default branch alone would fail the checkout rather than
  // quietly fork.
  const rootRef = request.opts?.useBranch ?? request.branch;
  if (!request.repos || request.repos.length === 0) {
    return [
      {
        url: request.repoUrl,
        dest: dir,
        path: '',
        ...(rootRef ? { ref: rootRef } : {}),
        carryStageDir: `${dir}.carry`,
      },
    ];
  }
  const ordered = [...request.repos].sort(
    (a, b) => Number(b.primary ?? 0) - Number(a.primary ?? 0),
  );
  return ordered.map((r) => {
    // The job's own base applies to the primary, like `--from-branch` on a
    // folder of clones; every other repo forks from its own `base` or HEAD.
    const ref = r.base ?? (r.primary ? request.branch : undefined);
    return {
      url: r.url,
      dest: join(dir, r.path),
      path: r.path,
      ...(ref ? { ref } : {}),
      carryStageDir: join(`${dir}.carry`, r.path),
    };
  });
}

/**
 * The extras a single-repo job's committed `agentbox.yaml` lists, as clone
 * entries, after the trust check (multi-repo plan §4.1): a URL that is not
 * already a repo of a project the job's organization can see needs a human's
 * approval first. A denied or expired approval fails the job, naming the URLs.
 */
async function committedExtras(
  deps: CreateBoxDeps,
  request: CreateJobRequest,
  jobId: string,
  dir: string,
  tenant: TenantScope | undefined,
  log: (line: string) => void,
): Promise<ClonePlanEntry[]> {
  if (!deps.committedRepos) return [];
  const listed = await deps.committedRepos(dir, request.repoUrl);
  if (!listed || listed.length === 0) return [];
  const unknown: string[] = [];
  for (const r of listed) {
    if (!(deps.knownRepo && (await deps.knownRepo(r.url, tenant)))) unknown.push(r.url);
  }
  if (unknown.length > 0) {
    const approved = deps.approveRepos
      ? await deps.approveRepos({ jobId, repoUrl: request.repoUrl, urls: unknown, tenant, log })
      : false;
    if (!approved) {
      throw new Error(
        `not creating the box: the repos in ${request.repoUrl}'s agentbox.yaml were not approved (${unknown.join(', ')})`,
      );
    }
    log(`repos approved: ${unknown.join(', ')}`);
  }
  return listed.map((r) => ({
    url: r.url,
    dest: join(dir, r.path),
    path: r.path,
    ...(r.base ? { ref: r.base } : {}),
    carryStageDir: join(`${dir}.carry`, r.path),
  }));
}

/**
 * Build a {@link CreateBoxFn} from injected side-effecting steps: lease a push
 * token, clone the repo locally, provision the box from that checkout, clean up.
 */
export function makeControlPlaneCreateBox(deps: CreateBoxDeps): CreateBoxFn {
  return async (request, jobId, onStep, tenant, owner) => {
    const log = deps.logFor?.(jobId) ?? deps.log ?? (() => {});
    const step = onStep ?? (() => {});
    const dir = deps.tmpDir(jobId);
    try {
      // The account preflight is a few file reads; it times with the clone.
      step('clone-repo');
      const preflight = deps.preflight
        ? await deps.preflight(request, {
            ...(tenant ? { tenant } : {}),
            ...(owner ? { owner } : {}),
          })
        : undefined;
      const plan = clonePlan(request, dir);
      const several = Boolean(request.repos?.length);
      const cloneEach = async (entries: readonly ClonePlanEntry[], named: boolean) => {
        for (const c of entries) {
          try {
            log(`leasing a push token for ${c.url}`);
            const authedUrl = await deps.leaseRemoteUrl(c.url);
            const into = c.path ? `/workspace/${c.path}` : dir;
            log(`cloning ${c.url}${c.ref ? `@${c.ref}` : ''} into ${into}`);
            await deps.cloneRepo(authedUrl, c.url, c.dest, c.ref);
          } catch (err) {
            if (!named) throw aliasCloneError(request, err) ?? err;
            // Several repos: say which one failed; the others may be fine.
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(
              `could not clone ${c.url} (/workspace/${c.path}): ${gitFailureReason(msg)}`,
            );
          }
        }
      };
      await cloneEach(plan, several);
      if (!several) {
        // Root layout: the primary's committed agentbox.yaml may list extras.
        const extras = await committedExtras(deps, request, jobId, dir, tenant, log);
        if (extras.length > 0) {
          await cloneEach(extras, true);
          plan.push(...extras);
        }
      }
      // The PC's own top file (a folder of clones) wins over the project's
      // stored one (§4.4). Either sets up every repo, or `include:`s theirs.
      // Written after the clones, so no clone can land on it.
      const config =
        several && request.config !== undefined
          ? { text: request.config, from: "the folder's agentbox.yaml" }
          : request.projectId && deps.projectConfig
            ? await deps
                .projectConfig(request.projectId, tenant)
                .then((text) =>
                  text === null ? null : { text, from: "the project's agentbox.yaml" },
                )
            : null;
      if (config) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'agentbox.yaml'), config.text, { mode: 0o600 });
        log(`wrote ${config.from}`);
      }
      let carry: CarryEntryLike[] | undefined;
      if (deps.fetchSeedMaterial) {
        for (const c of plan) {
          try {
            const seed = await deps.fetchSeedMaterial(
              c.url,
              c.dest,
              // The requester's key names the one repo it sent (the root); any
              // other repo the hub keys itself.
              c.path ? undefined : request.repoKey,
              c.carryStageDir,
              tenant,
            );
            if (seed?.carry?.length) {
              carry = [...(carry ?? []), ...seed.carry.map((e) => carryIntoRepo(e, c.path))];
            }
            if (seed && seed.files > 0) {
              // Report what the seed was captured from: it can lag the branch tip
              // (the PC pushes it on create), and a surprising box is much easier
              // to explain when the job log says how old its local files are.
              const from = [
                seed.repoHeadSha ? `at ${seed.repoHeadSha.slice(0, 8)}` : null,
                seed.capturedAt ? `captured ${seed.capturedAt}` : null,
              ]
                .filter(Boolean)
                .join(', ');
              log(
                `applied ${String(seed.files)} seed file(s) from custody${c.path ? ` to ${c.path}` : ''}${from ? ` (${from})` : ''}`,
              );
            }
          } catch (err) {
            // Untracked/env material is a convenience: the box is still usable
            // without it, so say so and carry on rather than failing a create the
            // user is waiting on. `carry:` is NOT in that category — those paths
            // were shown to the user and approved, so applyProjectSeed throws for
            // them and that throw must not be swallowed here.
            // Matched by NAME, not by message prefix: a tar/fs failure while
            // unpacking approved entries throws a generic error, and swallowing it
            // would build the box without those files — the exact bug the loud
            // path exists to prevent. `applyProjectSeed` wraps every carry failure
            // in `CarrySeedError` so this test can't miss one.
            if (err instanceof Error && err.name === 'CarrySeedError') throw err;
            const msg = err instanceof Error ? err.message : String(err);
            log(
              `seed material unavailable${c.path ? ` for ${c.path}` : ''} (continuing with a bare clone): ${msg}`,
            );
          }
        }
      }
      log(`provisioning ${request.provider} box from the clone`);
      const box = await deps.createBox({
        ...(preflight !== undefined ? { preflight } : {}),
        workspacePath: dir,
        name: request.name,
        repoUrl: request.repoUrl,
        ...(request.repoKey ? { repoKey: request.repoKey } : {}),
        ...(request.requester ? { requester: request.requester } : {}),
        ...(request.projectSubdir ? { projectSubdir: request.projectSubdir } : {}),
        ...(request.repos?.length ? { repos: request.repos } : {}),
        ...(request.projectId ? { projectId: request.projectId } : {}),
        ...(request.projectSubset ? { projectSubset: true as const } : {}),
        provider: request.provider,
        ...(carry ? { carry } : {}),
        // Carry the job's agent through to the box record + its plane
        // registration, so an adopting PC relaunches the right agent instead of
        // guessing. Without this a hub-created box adopts with no `lastAgent`.
        agent: request.agent,
        // A background `-i` run seeds a prompt: the worker starts the agent
        // in-box with these. Absent ⇒ a "cold" create (create --via-hub /
        // foreground) that the PC attaches later.
        prompt: request.prompt,
        agentArgs: request.agentArgs,
        startAgent: request.startAgent,
        // Box-shaping flags the CLI resolved, so a control-box create isn't built
        // with defaults where the user asked for a snapshot / image / env / etc.
        opts: request.opts,
        ...(tenant ? { tenant } : {}),
        ...(owner && (owner.ownerUserId || owner.createdByUserId) ? { owner } : {}),
        onLog: log,
        onStep: step,
      });
      log(`created box ${box.id}`);
      return {
        boxId: box.id,
        agentStartError: box.agentStartError,
        ...(box.warnings?.length ? { warnings: box.warnings } : {}),
      };
    } finally {
      await deps.cleanup(dir);
    }
  };
}

/**
 * Claim + run ONE queued create job. Returns the processed job id, or null when
 * the queue is empty (or the store has no create-job support). A throwing
 * `createBox` marks the job failed; only a store that throws while completing
 * the job propagates.
 */
export async function drainOneCreateJob(
  store: Store,
  createBox: CreateBoxFn,
  workerId: string,
): Promise<string | null> {
  if (!store.claimNextCreateJob || !store.completeCreateJob) return null;
  // The worker serves the whole hub: it claims every organization's jobs.
  const job = await store.claimNextCreateJob(workerId, ALL_ORGANIZATIONS);
  if (!job) return null;
  // Step timing (docs/sandbox-benchmark-plan.md, Phase 1): the create marks its
  // phases, this drain closes the last one and records them on the job.
  const clock = createStepClock();
  // Decide the outcome first and complete the job once, outside the try: a
  // store that throws while completing must not be retried as a create failure
  // (which would drop the box id and add a second failed step).
  let outcome: { status: 'done' | 'failed'; result: CreateJobResult };
  try {
    const { boxId, agentStartError, warnings } = await createBox(
      job.request,
      job.id,
      (s) => clock.begin(s),
      job.tenant,
      ownerStampOf(job),
    );
    const warned = warnings?.length ? { warnings } : {};
    if (agentStartError) {
      // The box was created; starting the agent in-box failed. Fail the job but
      // keep the box id so it's adoptable/attachable (the user re-logins + retries).
      // A create that did not mark its agent start still failed there, not in
      // its last provider step.
      clock.begin('agent-start');
      clock.end(false);
      outcome = {
        status: 'failed',
        result: {
          boxId,
          error: agentStartError,
          errorCategory: classifyLifecycleError(agentStartError, { step: 'agent-start' }),
          steps: clock.steps(),
          ...warned,
        },
      };
    } else {
      clock.end(true);
      outcome = { status: 'done', result: { boxId, steps: clock.steps(), ...warned } };
    }
  } catch (err) {
    // A failed job always ends on an `ok: false` step, even with none open.
    if (!clock.current()) clock.begin(clock.steps().length > 0 ? 'finalize' : 'preflight');
    const failedStep = clock.current();
    clock.end(false);
    outcome = {
      status: 'failed',
      result: {
        error: err instanceof Error ? err.message : String(err),
        errorCategory: classifyLifecycleError(err, failedStep ? { step: failedStep } : {}),
        steps: clock.steps(),
      },
    };
  }
  await store.completeCreateJob(job.id, outcome.status, outcome.result, ALL_ORGANIZATIONS);
  return job.id;
}

/**
 * Drain queued create jobs until the queue is empty or `max` is hit. Used by
 * the self-host worker loop and a Vercel cron tick. Returns the count processed.
 */
export async function drainCreateJobs(
  store: Store,
  createBox: CreateBoxFn,
  workerId: string,
  max = 10,
): Promise<number> {
  let processed = 0;
  while (processed < max) {
    const id = await drainOneCreateJob(store, createBox, workerId);
    if (!id) break;
    processed++;
  }
  return processed;
}
