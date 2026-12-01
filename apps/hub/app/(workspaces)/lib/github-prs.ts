// GitHub pull requests into the workspace timeline. The in-box `gh` shim records
// the PRs a box opens or merges; this sync covers everything else — the manager
// merging from the host, a merge on github.com, auto-merge landing later — by
// polling `gh pr list` for the repos the workspace's projects name. The dedupe
// keys are shared with the shim (`prTimelineEvents`), so both paths land once.
//
// Every `gh` call here is repo-addressed and runs with NO cwd: the repo comes
// from the workspace record's `repoUrl`, not from a checkout. A control box has
// no folder for any of it — its record of a project is a repo and nothing else —
// and reading one from disk is what used to make the sync answer `unavailable`
// there. One code path serves both hubs.
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hashProjectPath, repoKey, type MachineRef } from '@agentbox/config';
import { execa } from 'execa';
import {
  appendTimelineEvent,
  hostEntryOf,
  GH_PR_JSON_FIELDS,
  ghRepoArg,
  ghAccountSpawnEnv,
  gitAccountForRemote,
  isPrReady,
  listWorkspaces,
  prTimelineEvents,
  readTasks,
  readTimeline,
  activityLedger,
  recordActivity,
  TIMELINE_RETENTION_MS,
  workspaceForBox,
  type ActivityType,
  type GhPrJson,
  type TimelineEvent,
  type TimelineEventInput,
  type WorkspaceProject,
  type WorkspaceRecord,
} from '@agentbox/relay';
import { hubMachine, type BackendDeps, type GhExec } from '../../../lib/backend-deps';

/** `unavailable`: no `gh`, not logged in, or no GitHub repo behind the workspace. */
export type GithubSyncStatus = 'ok' | 'syncing' | 'unavailable';

export type PrLiveState = 'ready' | 'open' | 'merged' | 'closed';

export interface GithubPrSync {
  /** Start a sync when the last one is older than the interval; answers the current status. */
  kick(ws: WorkspaceRecord): GithubSyncStatus;
  /** The current status without starting a sync: `syncing` until one has finished. */
  status(wsId: string): GithubSyncStatus;
  /** Run one sync now and wait for it (tests, and a caller that needs it done). */
  syncNow(ws: WorkspaceRecord): Promise<GithubSyncStatus>;
  /** The state a PR had at the last sync, when this hub has seen it. */
  prState(repo: string, number: number): PrLiveState | undefined;
  /** Bumped whenever a sync changes a PR's state, so a reader can drop what it derived from them. */
  statesVersion(): number;
  /**
   * Whether a sync of this workspace has completed since the hub started. PR
   * states live in memory, so before that no logged `pr.ready` is confirmed.
   */
  synced(wsId: string): boolean;
  /**
   * The web URL of the GitHub repo behind a repo URL, from the cache a sync
   * fills. Never runs `gh`: undefined until a sync has looked that repo up.
   */
  webUrlForRepoUrl(repoUrl: string): string | undefined;
  /**
   * The same by project id — the workspace's own id for a repo, and, where this
   * hub has a folder for it, that folder's hash too (what a box fact carries).
   */
  webUrlForProject(projectId: string): string | undefined;
  /** The web URL of a repo (`owner/name`) a sync resolved, on the host it lives on. */
  webUrlForRepo(nameWithOwner: string): string | undefined;
}

export const GITHUB_SYNC_INTERVAL_MS = 60_000;
const GH_TIMEOUT_MS = 30_000;
const PR_LIST_LIMIT = 50;

export const defaultGhExec: GhExec = async (args, opts) => {
  // An account's token reaches gh only through a per-spawn, host-bound config.
  let spawned: { env: NodeJS.ProcessEnv; cleanup: () => Promise<void> };
  try {
    spawned =
      opts?.repoUrl !== undefined
        ? await ghAccountSpawnEnv(process.env, opts.repoUrl)
        : { env: process.env, cleanup: () => Promise.resolve() };
  } catch (err) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `could not prepare gh's credentials: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  try {
    const r = await execa('gh', args, {
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
      env: spawned.env,
      extendEnv: false,
      reject: false,
      timeout: GH_TIMEOUT_MS,
    });
    return {
      exitCode: typeof r.exitCode === 'number' ? r.exitCode : 1,
      stdout: String(r.stdout ?? ''),
      stderr: String(r.stderr ?? ''),
    };
  } finally {
    await spawned.cleanup();
  }
};

/** How long a definite "repo not found" for one credential is believed. */
export const REPO_MISS_TTL_MS = 10 * 60_000;

/** gh's answer for a repo this credential cannot see (GitHub says 404 for private). */
export function isDefiniteMiss(stderr: string): boolean {
  return /Could not resolve to a Repository|HTTP 404/i.test(stderr);
}

/**
 * Which credential a call for `repoUrl` uses, as a short irreversible
 * fingerprint: the account's token, else the hub's default `GH_TOKEN`.
 */
export function credentialFingerprint(repoUrl: string | undefined): string {
  const account = gitAccountForRemote(repoUrl);
  const material = account
    ? `account:${account.token}`
    : [
        process.env.GH_TOKEN,
        process.env.GITHUB_TOKEN,
        process.env.GH_ENTERPRISE_TOKEN,
        process.env.GITHUB_ENTERPRISE_TOKEN,
        // A stored `gh auth login` (or a re-login) changes gh's hosts.yml.
        ghHostsStamp(),
      ].join('\0');
  return createHash('sha256').update(material).digest('hex').slice(0, 16);
}

function ghHostsStamp(): string {
  const dir =
    process.env.GH_CONFIG_DIR ??
    (process.env.XDG_CONFIG_HOME
      ? join(process.env.XDG_CONFIG_HOME, 'gh')
      : join(homedir(), '.config', 'gh'));
  try {
    const st = statSync(join(dir, 'hosts.yml'));
    return `${String(st.mtimeMs)}:${String(st.size)}`;
  } catch {
    return '';
  }
}

interface WorkspaceSyncState {
  lastAt: number;
  running: Promise<GithubSyncStatus> | null;
  status: GithubSyncStatus | null;
  confirmed: boolean;
}

interface RepoRef {
  /** `owner/name`: the dedupe key's repo. */
  nameWithOwner: string;
  /** What `--repo` takes: `HOST/owner/name` off github.com. */
  arg: string;
  /** `https://<host>/owner/name`. */
  webUrl: string;
}

/**
 * The PR states a sync saw, into the activity ledger: every one the ledger does
 * not hold yet, not only the ones new to the timeline, so a write the ledger
 * missed once is retried on the next sync. Keyed like the timeline.
 */
async function recordPrActivity(
  wsId: string,
  events: readonly TimelineEventInput[],
  repoUrlOf: ReadonlyMap<string, string>,
): Promise<void> {
  const ledger = activityLedger();
  if (!ledger || events.length === 0) return;
  const held = await ledger.has(events.map((ev) => ev.key!)).catch(() => null);
  if (!held) return;
  for (const ev of events) {
    if (held.has(ev.key!)) continue;
    const repoUrl = ev.pr ? repoUrlOf.get(ev.pr.repo) : undefined;
    await recordActivity({
      id: ev.key!,
      type: ev.type as ActivityType,
      actor: 'github',
      ...(ev.at ? { at: ev.at } : {}),
      ...(ev.boxId ? { boxId: ev.boxId } : {}),
      ...(ev.boxName ? { boxName: ev.boxName } : {}),
      ...(ev.managerId ? { managerId: ev.managerId } : {}),
      ...(ev.branch ? { branch: ev.branch } : {}),
      ...(repoUrl ? { repoUrl } : {}),
      workspaceId: wsId,
      ...(ev.pr ? { pr: { repo: ev.pr.repo, number: ev.pr.number, url: ev.pr.url } } : {}),
    });
  }
}

export function createGithubPrSync(
  deps: BackendDeps,
  opts: { now?: () => number; intervalMs?: number; hostname?: () => string } = {},
): GithubPrSync {
  const gh = deps.ghExec ?? defaultGhExec;
  const host = (): MachineRef =>
    hubMachine({ ...deps, ...(opts.hostname ? { hostname: opts.hostname } : {}) });
  const now = opts.now ?? Date.now;
  const interval = opts.intervalMs ?? GITHUB_SYNC_INTERVAL_MS;
  const states = new Map<string, WorkspaceSyncState>();
  /** Keyed by normalised repo URL; `null` = not a GitHub repo, cached so it is not asked again. */
  const repoByUrl = new Map<string, RepoRef | null>();
  /** `<repo key>\0<credential fingerprint>` -> retry after (epoch ms). */
  const misses = new Map<string, number>();
  const refByProjectId = new Map<string, RepoRef>();
  /** The gh login per credential: `''` is the default, else `<host>/<login>` of an account. */
  const ghUsers = new Map<string, { login: string | null; at: number }>();
  const prStates = new Map<string, PrLiveState>();
  let statesVersion = 0;

  /**
   * Who `gh` is for `repoUrl`: the default login, or the login of the account
   * that repo's owner uses. Undefined `repoUrl` is the default.
   */
  async function currentUser(repoUrl?: string): Promise<string | null> {
    const account = gitAccountForRemote(repoUrl);
    const key = account ? `${account.host}/${account.login}` : '';
    const hit = ghUsers.get(key);
    if (hit && (hit.login !== null || now() - hit.at < interval)) return hit.login;
    const r = await gh(
      ['api', 'user', '--jq', '.login'],
      account && repoUrl !== undefined ? { repoUrl } : undefined,
    ).catch(() => null);
    const login = r && r.exitCode === 0 ? r.stdout.trim() || null : null;
    ghUsers.set(key, { login, at: now() });
    return login;
  }

  async function repoOf(project: WorkspaceProject): Promise<RepoRef | null> {
    const key = repoKey(project.repoUrl);
    // No remote: the project exists only where its folder is, and there is
    // nothing on GitHub to poll for it.
    if (!key) return null;
    if (repoByUrl.has(key)) return repoByUrl.get(key) ?? null;
    // A miss is remembered per credential (a fingerprint of the token that got
    // it) and for a while only: adding an account, replacing a token or being
    // granted access must all retry the lookup.
    const missKey = `${key}\0${credentialFingerprint(project.repoUrl)}`;
    const missUntil = misses.get(missKey);
    if (missUntil !== undefined && missUntil > now()) return null;
    const arg = ghRepoArg(project.repoUrl);
    if (!arg) {
      repoByUrl.set(key, null);
      return null;
    }
    const r = await gh(['repo', 'view', arg, '--json', 'nameWithOwner,url'], {
      repoUrl: project.repoUrl,
    }).catch(() => null);
    let ref: RepoRef | null = null;
    if (r && r.exitCode === 0) {
      try {
        const parsed = JSON.parse(r.stdout) as { nameWithOwner?: string; url?: string };
        if (parsed.nameWithOwner) {
          const host = parsed.url ? new URL(parsed.url).host : 'github.com';
          ref = {
            nameWithOwner: parsed.nameWithOwner,
            arg: host === 'github.com' ? parsed.nameWithOwner : `${host}/${parsed.nameWithOwner}`,
            webUrl: `https://${host}/${parsed.nameWithOwner}`,
          };
        }
      } catch {
        ref = null;
      }
    }
    // Only a definite "no such repo" is remembered: a timeout, a rate limit or
    // a 5xx says nothing about whether the repo is on GitHub.
    if (ref) {
      repoByUrl.set(key, ref);
      misses.delete(missKey);
    } else if (r && isDefiniteMiss(r.stderr)) {
      misses.set(missKey, now() + REPO_MISS_TTL_MS);
    }
    return ref;
  }

  async function sync(ws: WorkspaceRecord): Promise<GithubSyncStatus> {
    const user = await currentUser();
    // A dead default login still leaves the repos a GitHub account serves.
    const hasAccount = (p: WorkspaceProject): boolean => gitAccountForRemote(p.repoUrl) !== null;
    if (user === null && !ws.projects.some(hasAccount)) return 'unavailable';
    // The repos the workspace names, wherever they are checked out — including
    // nowhere. A project with no remote contributes none.
    const folders = hostEntryOf(ws.hosts, host())?.projectRoots ?? {};
    const repos = new Map<string, RepoRef>();
    const repoUrlOf = new Map<string, string>();
    const ledgerRows: TimelineEventInput[] = [];
    for (const project of ws.projects) {
      if (user === null && !hasAccount(project)) continue;
      const ref = await repoOf(project);
      if (!ref) continue;
      repos.set(ref.nameWithOwner, ref);
      repoUrlOf.set(ref.nameWithOwner, project.repoUrl || ref.webUrl);
      refByProjectId.set(project.id, ref);
      // A box's fact keys its project by the folder's hash, so a hub that HAS
      // the folder indexes the repo under that id too, for the branch links.
      const root = folders[project.id];
      if (root) refByProjectId.set(hashProjectPath(root), ref);
    }
    if (repos.size === 0) return 'unavailable';

    const [events, facts, tasks, workspaces] = await Promise.all([
      readTimeline(ws.id),
      deps.boxFacts ? deps.boxFacts().catch(() => []) : Promise.resolve([]),
      readTasks(ws.id).catch(() => []),
      listWorkspaces(),
    ]);
    const boxes = facts.filter((b) => workspaceForBox(workspaces, b, host())?.id === ws.id);
    const known = new Set<string>();
    for (const b of boxes) for (const br of b.branches) known.add(br);
    for (const ev of events) if (ev.branch) known.add(ev.branch);
    const since = ws.createdAt.slice(0, 10);
    const floor = now() - TIMELINE_RETENTION_MS;
    let appended = 0;

    for (const ref of repos.values()) {
      const repoUrl = repoUrlOf.get(ref.nameWithOwner);
      const repoUser = gitAccountForRemote(repoUrl) ? await currentUser(repoUrl) : user;
      const r = await gh(
        [
          'pr',
          'list',
          '--repo',
          ref.arg,
          '--state',
          'all',
          '--limit',
          String(PR_LIST_LIMIT),
          '--search',
          `updated:>=${since}`,
          '--json',
          GH_PR_JSON_FIELDS,
        ],
        repoUrl !== undefined ? { repoUrl } : undefined,
      ).catch(() => null);
      if (!r || r.exitCode !== 0) continue;
      let prs: GhPrJson[];
      try {
        prs = JSON.parse(r.stdout) as GhPrJson[];
      } catch {
        continue;
      }
      for (const pr of prs) {
        const prKey = `${ref.nameWithOwner}#${String(pr.number)}`;
        const live: PrLiveState =
          pr.state === 'MERGED'
            ? 'merged'
            : pr.state === 'CLOSED'
              ? 'closed'
              : isPrReady(pr)
                ? 'ready'
                : 'open';
        if (prStates.get(prKey) !== live) {
          prStates.set(prKey, live);
          statesVersion += 1;
        }
        // A PR is the workspace's when its branch is one the workspace worked
        // on, or when the gh user opened it — which is how the manager's own
        // host-side PRs get in.
        if (!known.has(pr.headRefName) && pr.author?.login !== repoUser) continue;
        const box = boxes.find((b) => b.branches.includes(pr.headRefName));
        const seen = events.find((ev) => ev.branch === pr.headRefName && ev.boxId);
        const boxTaskIds = box
          ? tasks.filter((t) => t.boxId === box.id).map((t) => t.id)
          : undefined;
        const taskIds = boxTaskIds?.length ? boxTaskIds : seen?.taskIds;
        const base: Omit<TimelineEvent, 'id' | 'at' | 'type' | 'pr' | 'key'> = {
          actor: 'github',
          ...(box ? { boxId: box.id, boxName: box.name } : {}),
          ...(!box && seen?.boxId ? { boxId: seen.boxId } : {}),
          ...(!box && seen?.boxName ? { boxName: seen.boxName } : {}),
          ...(seen?.managerId ? { managerId: seen.managerId } : {}),
          ...(taskIds?.length ? { taskIds } : {}),
        };
        for (const ev of prTimelineEvents(
          pr,
          ref.nameWithOwner,
          base,
          new Date(now()).toISOString(),
        )) {
          // An event older than the log keeps is dropped by the next compaction
          // anyway; appending it would only re-add what was compacted away.
          if (ev.at && Date.parse(ev.at) < floor) continue;
          if (await appendTimelineEvent(ws.id, ev).catch(() => null)) appended += 1;
          if (ev.key) ledgerRows.push(ev);
        }
      }
    }
    await recordPrActivity(ws.id, ledgerRows, repoUrlOf);
    if (appended > 0) deps.notify();
    return 'ok';
  }

  function stateOf(wsId: string): WorkspaceSyncState {
    let st = states.get(wsId);
    if (!st) {
      st = { lastAt: 0, running: null, status: null, confirmed: false };
      states.set(wsId, st);
    }
    return st;
  }

  function run(ws: WorkspaceRecord): Promise<GithubSyncStatus> {
    const st = stateOf(ws.id);
    if (st.running) return st.running;
    st.running = sync(ws)
      .catch((): GithubSyncStatus => 'unavailable')
      .then((status) => {
        st.status = status;
        if (status === 'ok') st.confirmed = true;
        st.lastAt = now();
        st.running = null;
        return status;
      });
    return st.running;
  }

  return {
    kick(ws) {
      const st = stateOf(ws.id);
      if (!st.running && now() - st.lastAt >= interval) void run(ws);
      return st.status ?? 'syncing';
    },
    status(wsId) {
      return states.get(wsId)?.status ?? 'syncing';
    },
    syncNow: run,
    prState(repo, number) {
      return prStates.get(`${repo}#${String(number)}`);
    },
    statesVersion: () => statesVersion,
    synced(wsId) {
      return states.get(wsId)?.confirmed ?? false;
    },
    webUrlForRepoUrl(repoUrl) {
      const key = repoKey(repoUrl);
      return key === undefined ? undefined : (repoByUrl.get(key)?.webUrl ?? undefined);
    },
    webUrlForProject(projectId) {
      return refByProjectId.get(projectId)?.webUrl;
    },
    webUrlForRepo(nameWithOwner) {
      for (const ref of repoByUrl.values()) {
        if (ref?.nameWithOwner === nameWithOwner) return ref.webUrl;
      }
      return undefined;
    },
  };
}
