// The box seams the timeline reads (`BackendDeps.boxFacts` / `boxFact` /
// `boxDiffStat`), built from the host's box records. Kept out of
// `lib/hub-backend.ts`, which only hands in the functions it owns.
import { hashProjectPath, type MachineRef } from '@agentbox/config';
import type { BoxRecord, Provider } from '@agentbox/core';
import { boxPrimaryRepoPath, boxRepos, isMultiRepoBox } from '@agentbox/sandbox-core';
import type { ListedBox } from '@agentbox/sandbox-docker';
import { boxPushLineStat, type HostArg, type PushLineStat } from '@agentbox/relay';
import { subscriptionOf } from '../../(subscriptions)/lib/accounts';
import { registrationProjectKey } from '../../(projects)/lib/project-key';
import {
  hubMachine,
  type DiffStat,
  type TimelineBoxFact,
  type TimelineRepoFact,
} from '../../../lib/backend-deps';
import { localFolderOf, registrationOfRecord } from './box-view';
import { parseShortstat } from '../../(workspaces)/lib/timeline';

export interface BoxFactSources {
  listBoxes(): Promise<ListedBox[]>;
  /** The persisted record for one box (`state.json`), with no per-box probing. */
  readBoxRecord(id: string): Promise<BoxRecord | undefined>;
  providerForBox(box: BoxRecord): Promise<Provider>;
  /**
   * The box repo's `origin`: `git remote` in its host checkout, or the box's
   * Store registration when there is no checkout here. Absent in a test, where
   * the folder join is the only one exercised.
   */
  originUrlOf?(box: BoxRecord): Promise<string | undefined>;
  hostname?(): string;
  machineId?(): string;
}

const STATE_PROBE_TIMEOUT_MS = 3000;

export function boxFactOf(
  b: BoxRecord & { state?: string },
  extra: { originUrl?: string; host?: HostArg } = {},
): TimelineBoxFact {
  const root = b.projectRoot ?? b.workspacePath ?? b.id;
  // The project id the Box payload carries: the repo's, when there is no folder.
  // A box in a multi-repo project's container folder still joins its workspace
  // by that folder. TODO(multi-repo Phase 6): a hub-built box of a multi-repo
  // project has neither; its registration must carry the project id, used here.
  const projectId = localFolderOf(b)
    ? hashProjectPath(root)
    : registrationProjectKey(
        registrationOfRecord(extra.originUrl ? { ...b, originUrl: extra.originUrl } : b),
      ).id;
  const tree = b.gitWorktrees?.[0];
  const branches = [
    tree?.sanctionedBranch,
    tree?.branch,
    b.cloud?.sanctionedBranch,
    b.cloud?.workspaceBranch,
  ].filter((x): x is string => Boolean(x));
  const agent = b.lastAgent === 'claude-code' ? 'claude' : b.lastAgent;
  return {
    id: b.id,
    name: b.name,
    branches: [...new Set(branches)],
    ...(b.state ? { state: b.state } : {}),
    ...(agent ? { agent } : {}),
    provider: b.provider ?? 'docker',
    ...(agent ? { account: subscriptionOf(b, agent) } : {}),
    projectRoot: root,
    projectId,
    ...(extra.originUrl ? { originUrl: extra.originUrl } : {}),
    ...(extra.host ? { host: extra.host } : {}),
    ...(isMultiRepoBox(b) ? { repos: repoFactsOf(b, extra.originUrl) } : {}),
  };
}

/** A box's repos for its fact; the primary falls back to the box's origin, as push does. */
function repoFactsOf(b: BoxRecord, boxOrigin: string | undefined): TimelineRepoFact[] {
  return boxRepos(b).map((r) => {
    const w = r.worktree;
    const origin = w?.originUrl ?? (r.primary ? boxOrigin : undefined);
    const fact: TimelineRepoFact = {
      name: r.name,
      containerPath: r.containerPath,
      primary: r.primary,
      branch: w?.sanctionedBranch ?? w?.branch ?? '',
    };
    if (origin) fact.originUrl = origin;
    if (w?.repoKey) fact.repoKey = w.repoKey;
    if (w?.hostMainRepo) fact.hostRepo = w.hostMainRepo;
    return fact;
  });
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(undefined), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve(undefined);
      },
    );
  });
}

export function createBoxFactSeams(src: BoxFactSources): {
  boxFacts(): Promise<TimelineBoxFact[]>;
  boxFact(id: string, opts?: { withState?: boolean }): Promise<TimelineBoxFact | undefined>;
  boxDiffStat(box: TimelineBoxFact): Promise<DiffStat | null>;
  boxPushStat(boxId: string, opts?: { before?: string }): Promise<PushLineStat | undefined>;
  boxRefTip(boxId: string, ref: string): Promise<string | undefined>;
} {
  // The record a fact was built from, so a diff of a box that was just listed
  // does not list the whole fleet again to find it.
  const recordOf = new WeakMap<TimelineBoxFact, BoxRecord>();
  const remember = (fact: TimelineBoxFact, rec: BoxRecord): TimelineBoxFact => {
    recordOf.set(fact, rec);
    return fact;
  };
  const host = (): MachineRef =>
    hubMachine({
      ...(src.hostname ? { hostname: () => src.hostname!() } : {}),
      ...(src.machineId ? { machineId: () => src.machineId!() } : {}),
    });
  // Resolving an origin spawns git (or reads the Store), and `boxFacts()` runs on
  // the timeline poll path for the whole fleet: memoized per box, since a box's
  // repo does not change under it.
  //
  // Only a RESOLVED origin is kept. A miss — the checkout is not there yet, git
  // failed, the registration has not been written — is transient, and caching it
  // for the hub's lifetime left the box unable to join its workspace by repo
  // until someone restarted the hub.
  const origins = new Map<string, Promise<string | undefined>>();
  const originOf = (rec: BoxRecord): Promise<string | undefined> => {
    if (!src.originUrlOf) return Promise.resolve(undefined);
    let hit = origins.get(rec.id);
    if (!hit) {
      hit = src.originUrlOf(rec).catch(() => undefined);
      origins.set(rec.id, hit);
      // Kept only while it is in flight, so one listing still resolves it once.
      void hit.then((url) => {
        if (!url) origins.delete(rec.id);
      });
    }
    return hit;
  };
  const factOf = async (
    rec: BoxRecord & { state?: string },
    source: BoxRecord,
  ): Promise<TimelineBoxFact> => {
    const originUrl = await originOf(source);
    return remember(boxFactOf(rec, { host: host(), ...(originUrl ? { originUrl } : {}) }), source);
  };
  return {
    async boxFacts() {
      return Promise.all((await src.listBoxes()).map((b) => factOf(b, b)));
    },
    async boxFact(id, opts) {
      const rec = await src.readBoxRecord(id);
      if (!rec) return undefined;
      let state: string | undefined;
      if (opts?.withState) {
        state =
          rec.provider && rec.provider !== 'docker'
            ? rec.cloud?.lastState
            : await withTimeout(
                src.providerForBox(rec).then((p) => p.probeState(rec)),
                STATE_PROBE_TIMEOUT_MS,
              );
      }
      return factOf(state ? { ...rec, state } : rec, rec);
    },
    async boxDiffStat(fact) {
      const box = recordOf.get(fact) ?? (await src.readBoxRecord(fact.id));
      if (!box) return null;
      const provider = await src.providerForBox(box);
      const r = await provider.exec(box, ['git', 'diff', '--shortstat'], {
        cwd: boxPrimaryRepoPath(box),
      });
      return r.exitCode === 0 ? parseShortstat(r.stdout) : null;
    },
    // The +/- lines of a push this hub has no checkout to measure: a control box
    // holds no working copy of the repo, and a box created by its worker points
    // at a temp clone the job deleted.
    async boxPushStat(boxId, opts) {
      const box = await src.readBoxRecord(boxId);
      if (!box) return undefined;
      const provider = await src.providerForBox(box);
      return boxPushLineStat(
        (args) => provider.exec(box, ['git', ...args], { cwd: boxPrimaryRepoPath(box) }),
        opts ?? {},
      );
    },
    async boxRefTip(boxId, ref) {
      const box = await src.readBoxRecord(boxId);
      if (!box) return undefined;
      const provider = await src.providerForBox(box);
      const r = await withTimeout(
        provider.exec(box, ['git', 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
          cwd: boxPrimaryRepoPath(box),
        }),
        STATE_PROBE_TIMEOUT_MS,
      );
      const sha = r && r.exitCode === 0 ? r.stdout.trim() : '';
      return /^[0-9a-f]{7,64}$/u.test(sha) ? sha : undefined;
    },
  };
}
