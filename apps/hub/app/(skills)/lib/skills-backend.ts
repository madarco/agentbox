// The skills-library operations that need more than custody (docs/hub-skills-plan.md,
// Phase 5): hub-side git and marketplace fetches, version diffs, and the
// `skills.sync` fan-out to running boxes. They run in the custom server's scope
// as part of the host backend, because the routes can't import
// @agentbox/sandbox-core (execa) in the standalone build.
import {
  addFromGit,
  addFromMarketplace,
  parseGitSpec,
  refreshAllSkills,
  refreshSkill,
  type AddOpts,
  type AddResult,
  type MarketplaceSpec,
  type RefreshOutcome,
  type SourceDeps,
} from './skill-sources';
import { diffSkillVersions, type SkillDiff } from './skill-diff';
import {
  skillsStatusOverview,
  syncSkillBoxes,
  type SkillBoxesDeps,
  type SkillsStatusOverview,
  type SkillSyncOutcome,
} from './skill-boxes';
import {
  readSkillMd,
  saveSkillMd,
  type SkillMdRead,
  type SkillMdSaveInput,
  type SkillMdSaveResult,
} from './skill-editor';
import {
  approveSkillUpdate,
  resolveSkillVersion,
  readSkillMeta,
  SkillsError,
  type SkillsStore,
  type SkillSummary,
  type SkillWriter,
} from './skills';

export interface AddSkillsInput extends AddOpts {
  git?: { url: string; ref?: string; path?: string };
  marketplace?: MarketplaceSpec;
}

export interface SkillsBackend {
  /** Fetch a git repo or a marketplace plugin and import its skills. Throws `SkillsError`. */
  addSkills(
    input: AddSkillsInput,
    opts?: { allowFile?: boolean; writer?: SkillWriter },
  ): Promise<AddResult>;
  /** Re-fetch git/marketplace skills (all of them when `names` is absent). */
  refreshSkills(names?: string[], opts?: { allowFindings?: boolean }): Promise<RefreshOutcome[]>;
  /** Apply pending versions and sync the boxes that hold them. */
  approveSkills(
    names: string[],
    /** Approve only if the pending version is still this one (what the user reviewed). */
    opts?: { version?: string },
  ): Promise<{ applied: { name: string; from: string; to: string; skill: SkillSummary }[] }>;
  skillDiff(name: string, opts?: { from?: string; to?: string }): Promise<SkillDiff>;
  syncSkillBoxes(opts?: {
    boxIds?: string[];
    names?: string[];
    recorded?: boolean;
  }): Promise<SkillSyncOutcome[]>;
  /** Pending updates and the live boxes behind, for a badge. */
  skillsStatus(): Promise<SkillsStatusOverview>;
  /** A version's SKILL.md (default: current), for the web editor. */
  readSkillMd(name: string, version?: string): Promise<SkillMdRead>;
  /** Save SKILL.md as a new upload version (or a new skill); running boxes sync. */
  saveSkillMd(name: string, input: SkillMdSaveInput): Promise<SkillMdSaveResult>;
  /**
   * `current` moved for these skills: sync every running box behind on them.
   * Fire-and-forget; the route has already answered.
   */
  skillsChanged(names: string[]): void;
  /** A current version's tarball was rewritten (repaired): re-sync every box holding it. */
  skillsRepaired(names: string[]): void;
  /**
   * A skill was unskipped: sync every box that ever pulled from this hub, so a
   * running box gets it back now. Fire-and-forget.
   */
  skillUnskipped(name: string): void;
}

export interface SkillsBackendDeps extends Omit<SkillBoxesDeps, 'store'> {
  store(): SkillsStore | null;
  maxTarballBytes?(): number | undefined;
}

function storeOrThrow(deps: SkillsBackendDeps): SkillsStore {
  const s = deps.store();
  if (!s) throw new SkillsError('invalid_request', 'custody is not enabled on this hub');
  return s;
}

export function createSkillsBackend(deps: SkillsBackendDeps): SkillsBackend {
  const sourceDeps = (extra: Partial<SourceDeps> = {}): SourceDeps => {
    const max = deps.maxTarballBytes?.();
    return {
      store: storeOrThrow(deps),
      ...(max !== undefined ? { maxTarballBytes: max } : {}),
      ...extra,
    };
  };
  const boxDeps = (): SkillBoxesDeps => ({ ...deps, store: storeOrThrow(deps) });
  const fanOut = (names: string[], how: 'changed' | 'repaired' = 'changed'): void => {
    if (names.length === 0) return;
    void syncSkillBoxes(boxDeps(), how === 'repaired' ? { holding: names } : { names })
      .then((r) => {
        const synced = r.filter((o) => o.status === 'synced').length;
        if (r.length > 0) {
          deps.log(
            `skills: ${names.join(', ')} ${how}; synced ${String(synced)}/${String(r.length)} box(es)`,
          );
        }
      })
      .catch((err: unknown) =>
        deps.log(`skills: fan-out failed: ${err instanceof Error ? err.message : String(err)}`),
      );
  };
  return {
    async addSkills(input, opts = {}) {
      const d = sourceDeps({
        allowFile: opts.allowFile === true,
        ...(opts.writer ? { writer: opts.writer } : {}),
      });
      const addOpts: AddOpts = {
        ...(input.skills ? { skills: input.skills } : {}),
        ...(input.policy ? { policy: input.policy } : {}),
        ...(input.allowFindings ? { allowFindings: true } : {}),
        ...(input.dryRun ? { dryRun: true } : {}),
      };
      let res: AddResult;
      if (input.git) {
        const spec = parseGitSpec(
          input.git.url,
          {
            ...(input.git.ref ? { ref: input.git.ref } : {}),
            ...(input.git.path ? { path: input.git.path } : {}),
          },
          { allowFile: opts.allowFile === true },
        );
        res = await addFromGit(d, spec, addOpts);
      } else if (input.marketplace) {
        const m = input.marketplace;
        const spec = parseGitSpec(m.url, m.ref ? { ref: m.ref } : {}, {
          allowFile: opts.allowFile === true,
        });
        res = await addFromMarketplace(
          d,
          {
            marketplace: m.marketplace,
            plugin: m.plugin,
            url: spec.url,
            ...(spec.ref ? { ref: spec.ref } : {}),
          },
          addOpts,
        );
      } else {
        throw new SkillsError('invalid_request', 'body needs {git} or {marketplace}');
      }
      // Re-adding an existing skill can move its current version.
      fanOut(res.imported.filter((i) => i.currentChanged).map((i) => i.name));
      return res;
    },

    async refreshSkills(names, opts = {}) {
      const d = sourceDeps();
      const out = names
        ? await Promise.all(names.map((n) => refreshSkill(d, n, opts)))
        : await refreshAllSkills(d, opts);
      fanOut(out.filter((o) => o.status === 'applied').map((o) => o.name));
      return out;
    },

    async approveSkills(names, opts = {}) {
      const store = storeOrThrow(deps);
      const applied = [];
      for (const n of names) {
        applied.push(
          opts.version
            ? await approveSkillUpdate(
                store,
                n,
                await resolveSkillVersion(store, n, opts.version),
                new Date(),
                { onlyPending: true },
              )
            : await approveSkillUpdate(store, n),
        );
      }
      fanOut(applied.filter((a) => a.from !== a.to).map((a) => a.name));
      return { applied };
    },

    async skillDiff(name, opts = {}) {
      const store = storeOrThrow(deps);
      if (!(await readSkillMeta(store, name))) {
        throw new SkillsError('not_found', `no skill '${name}' on this hub`);
      }
      const from = opts.from ? await resolveSkillVersion(store, name, opts.from) : undefined;
      const to = opts.to ? await resolveSkillVersion(store, name, opts.to) : undefined;
      return diffSkillVersions(store, name, { ...(from ? { from } : {}), ...(to ? { to } : {}) });
    },

    syncSkillBoxes: (opts = {}) => syncSkillBoxes(boxDeps(), opts),

    skillsStatus: () => skillsStatusOverview(boxDeps()),

    async readSkillMd(name, version) {
      const store = storeOrThrow(deps);
      const v = version ? await resolveSkillVersion(store, name, version) : undefined;
      return readSkillMd(store, name, v);
    },

    async saveSkillMd(name, input) {
      const max = deps.maxTarballBytes?.();
      const res = await saveSkillMd(
        storeOrThrow(deps),
        name,
        input,
        max !== undefined ? { maxTarballBytes: max } : {},
      );
      if (res.currentChanged) fanOut([name]);
      return res;
    },

    skillsChanged: (names) => fanOut(names),
    skillsRepaired: (names) => fanOut(names, 'repaired'),

    skillUnskipped(name) {
      void syncSkillBoxes(boxDeps(), { recorded: true })
        .then((r) => {
          if (r.length > 0) {
            const synced = r.filter((o) => o.status === 'synced').length;
            deps.log(
              `skills: ${name} unskipped; synced ${String(synced)}/${String(r.length)} box(es)`,
            );
          }
        })
        .catch((err: unknown) =>
          deps.log(
            `skills: unskip sync failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    },
  };
}
