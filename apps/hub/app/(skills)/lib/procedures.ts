// The skills procedures: the library (list, add from a source, policy, discard,
// approve, diff, refresh, the SKILL.md editor), the "never sync" list, skill
// bindings, the badge overview and the comparison with a machine. Served at
// /api/v1/{skills,skill-machines,skill-skips,skill-bindings,skill-status} and
// /api/rpc/skills/* (lib/orpc-handlers.ts).
//
// Skills live in custody files (`~/.agentbox` on the hub), which stay hub-wide:
// nothing here reads `context.tenant`. A skill may belong to a person (it then
// reaches only their boxes); writes go through `skillWriterOf(context)`, which
// the library checks against the skill's owner.
import { ORPCError } from '@orpc/server';
import { apiError } from '@agentbox/hub-api';
import { bindingsAt, scopeIdProblem } from '@agentbox/core';
import { hub } from '@/lib/orpc';
import {
  BACKEND_UNAVAILABLE,
  CUSTODY_UNAVAILABLE,
  fileGitAllowed,
  skillBytesReadAllowed,
  skillMachineActAllowed,
  skillMachineCompareAllowed,
  skillsErrorParts,
} from './http';
import {
  discardSkill,
  listSkills,
  parsePolicy,
  publishSkillToTeam,
  setSkillPolicy,
  withdrawTeamRequest,
} from './skills';
import { skillWriterOf, withSkillOwnerNames } from './skill-owners';
import { listSkippedSkills, setSkillSkipped } from './skill-skips';
import {
  getSkillBindings,
  parseBindingChanges,
  parseBindingTarget,
  parseBindingsKind,
  previewSkillSet,
  putSkillBindings,
} from './skill-bindings';

const VERSION_RE = /^[0-9a-f]{7,64}$/;
const CONTENT_READ =
  'reading skill content needs the admin token or an enrolled device token (X-Agentbox-Admin-Token)';
const MACHINE_ACT =
  'moving skills to and from a machine needs the owner session or the admin token (a device token is refused)';

/** Run a skills operation; a refusal becomes the envelope error the old routes answered. */
async function skillsCall<T>(fallback: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ORPCError) throw err;
    const { code, message, details } = skillsErrorParts(err, fallback);
    throw apiError(code, message, details);
  }
}

/** The custody store the library lives in; 503 on a hub without custody. */
const withStore = hub.middleware(async ({ next }) => {
  const store = globalThis.__AGENTBOX_HUB_CUSTODY;
  if (!store) throw apiError('backend_unavailable', CUSTODY_UNAVAILABLE);
  return next({ context: { store } });
});

/** The in-process host backend (git fetches, box sync, machines); 503 without it. */
const withBackend = hub.middleware(async ({ next }) => {
  const backend = globalThis.__AGENTBOX_HUB_BACKEND;
  if (!backend) throw apiError('backend_unavailable', BACKEND_UNAVAILABLE);
  return next({ context: { backend } });
});

/**
 * A skill's content (the diff, SKILL.md): the elevated read, not the API key alone.
 * These gates read `context.headers`, not just `context.adminToken`: custody's
 * rule also takes an enrolled device's token in the admin-token header (it has
 * to be verified as that token, not matched) and the server's loopback stamp,
 * neither of which the shared context carries.
 */
const contentRead = hub.middleware(async ({ context, next }) => {
  if (!skillBytesReadAllowed(context.actor, context.headers)) {
    throw apiError('unauthorized', CONTENT_READ);
  }
  return next();
});

/** Pull and send act on a PC: the owner only, never a device token. */
const machineAct = hub.middleware(async ({ context, next }) => {
  if (!skillMachineActAllowed(context, context.headers)) {
    throw apiError('forbidden', MACHINE_ACT);
  }
  return next();
});

/** Compare: the owner, or that machine's own device token. */
const machineCompare = hub.middleware(async ({ context, next }, input: unknown) => {
  const id = (input as { id?: unknown } | undefined)?.id;
  if (!skillMachineCompareAllowed(context, context.headers, typeof id === 'string' ? id : '')) {
    throw apiError(
      'forbidden',
      "reading a machine's skills needs the owner session, the admin token, or that machine's own device token",
    );
  }
  return next();
});

/** What the routes accepted as a source field: a non-empty string of at most 2 KiB. */
const sourceStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 && v.length <= 2048 ? v : undefined;

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;

/** `names` as the routes read it: the strings of an array, anything else empty. */
const nameList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string') : [];

const s = hub.skills;

export const skillsRouter = hub.skills.router({
  list: s.list.use(withStore).handler(({ context }) =>
    skillsCall('skills list failed', async () => {
      const listing = await listSkills(context.store);
      return { ...listing, skills: await withSkillOwnerNames(listing.skills) };
    }),
  ),

  add: s.add.use(withBackend).handler(({ context, input }) => {
    const body = input;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw apiError('invalid_request', 'expected a JSON object body');
    }
    const b = body as Record<string, unknown>;
    return skillsCall('skill add failed', async () => {
      const git = asRecord(b.git);
      const market = asRecord(b.marketplace);
      const skills = Array.isArray(b.skills)
        ? b.skills.filter((x): x is string => typeof x === 'string')
        : undefined;
      const base = {
        ...(skills ? { skills } : {}),
        ...(b.policy !== undefined ? { policy: parsePolicy(b.policy) } : {}),
        ...(b.allowFindings === true ? { allowFindings: true } : {}),
        ...(b.dryRun === true ? { dryRun: true } : {}),
      };
      const allowFile = {
        allowFile: fileGitAllowed(context.headers),
        writer: skillWriterOf(context),
      };
      if (git && sourceStr(git.url)) {
        return context.backend.addSkills(
          {
            ...base,
            git: {
              url: sourceStr(git.url)!,
              ...(sourceStr(git.ref) ? { ref: sourceStr(git.ref)! } : {}),
              ...(sourceStr(git.path) ? { path: sourceStr(git.path)! } : {}),
            },
          },
          allowFile,
        );
      }
      if (market && sourceStr(market.url) && sourceStr(market.plugin)) {
        return context.backend.addSkills(
          {
            ...base,
            marketplace: {
              marketplace: sourceStr(market.marketplace) ?? sourceStr(market.url)!,
              url: sourceStr(market.url)!,
              plugin: sourceStr(market.plugin)!,
              ...(sourceStr(market.ref) ? { ref: sourceStr(market.ref)! } : {}),
            },
          },
          allowFile,
        );
      }
      throw apiError('invalid_request', 'body needs {git: {url}} or {marketplace: {url, plugin}}');
    });
  }),

  setPolicy: s.setPolicy
    .use(withStore)
    .handler(({ context, input }) =>
      skillsCall('skill update failed', () =>
        setSkillPolicy(context.store, input.name, input.policy),
      ),
    ),

  discard: s.discard.use(withStore).handler(({ context, input }) =>
    skillsCall('skill discard failed', async () => {
      const res = await discardSkill(context.store, input.name, skillWriterOf(context));
      // Boxes holding it are now behind (the skill is gone): sync removes it.
      globalThis.__AGENTBOX_HUB_BACKEND?.skillsChanged([input.name]);
      return { name: input.name, ...res };
    }),
  ),

  approve: s.approve.use(withBackend).handler(({ context, input }) => {
    const { version } = input;
    if (version !== undefined && !VERSION_RE.test(version)) {
      throw apiError('invalid_request', 'version must be 7 to 64 hex characters');
    }
    return skillsCall('skill approve failed', async () => {
      const { applied } = await context.backend.approveSkills(
        [input.name],
        version ? { version } : {},
      );
      return applied[0]!;
    });
  }),

  diff: s.diff
    .use(withBackend)
    .use(contentRead)
    .handler(({ context, input }) =>
      skillsCall('skill diff failed', () =>
        context.backend.skillDiff(input.name, {
          ...(input.from ? { from: input.from } : {}),
          ...(input.to ? { to: input.to } : {}),
        }),
      ),
    ),

  refresh: s.refresh.use(withBackend).handler(({ context, input }) =>
    skillsCall('skill refresh failed', async () => {
      const [outcome] = await context.backend.refreshSkills([input.name], {
        ...(input.allowFindings === true ? { allowFindings: true } : {}),
      });
      return outcome!;
    }),
  ),

  readMd: s.readMd
    .use(withBackend)
    .use(contentRead)
    .handler(({ context, input }) =>
      skillsCall('skill read failed', () => context.backend.readSkillMd(input.name, input.version)),
    ),

  saveMd: s.saveMd.use(withBackend).handler(({ context, input }) =>
    skillsCall('skill save failed', () =>
      context.backend.saveSkillMd(input.name, {
        content: input.content,
        ...(input.base !== undefined ? { base: input.base } : {}),
        ...(input.allowFindings === true ? { allowFindings: true } : {}),
        writer: skillWriterOf(context),
      }),
    ),
  ),

  team: s.team.use(withStore).handler(({ context, input }) =>
    skillsCall('skill team move failed', async () => {
      const res = await publishSkillToTeam(context.store, input.name, skillWriterOf(context));
      // Every box may now take it: the ones its bindings select get it at once.
      if (res.result === 'published') globalThis.__AGENTBOX_HUB_BACKEND?.skillUnskipped(input.name);
      const [skill] = await withSkillOwnerNames([res.skill]);
      return { result: res.result, skill: skill! };
    }),
  ),

  teamWithdraw: s.teamWithdraw.use(withStore).handler(({ context, input }) =>
    skillsCall('skill team request failed', async () => {
      const res = await withdrawTeamRequest(context.store, input.name, skillWriterOf(context));
      const [skill] = await withSkillOwnerNames([res.skill]);
      return { result: res.result, skill: skill! };
    }),
  ),

  status: s.status
    .use(withBackend)
    .handler(({ context }) =>
      skillsCall('skill status failed', () => context.backend.skillsStatus()),
    ),

  machines: s.machines
    .use(withBackend)
    .handler(({ context }) =>
      skillsCall('listing machines failed', () => context.backend.skillMachines()),
    ),

  compare: s.compare
    .use(withBackend)
    .use(machineCompare)
    .handler(({ context, input }) =>
      skillsCall('skills comparison failed', () => context.backend.compareMachineSkills(input.id)),
    ),

  pull: s.pull
    .use(withBackend)
    .use(machineAct)
    .handler(({ context, input }) => {
      const names = nameList(input.names);
      if (names.length === 0) throw apiError('invalid_request', 'body needs {names: string[]}');
      return skillsCall('pull failed', async () => ({
        results: await context.backend.pullSkills(input.id, names, {
          ...(input.allowFindings === true ? { allowFindings: true } : {}),
          writer: skillWriterOf(context),
        }),
      }));
    }),

  send: s.send
    .use(withBackend)
    .use(machineAct)
    .handler(({ context, input }) => {
      const names = nameList(input.names);
      if (names.length === 0) throw apiError('invalid_request', 'body needs {names: string[]}');
      return skillsCall('send failed', async () => ({
        results: await context.backend.sendSkills(input.id, names, {
          ...(input.overwrite === true ? { overwrite: true } : {}),
        }),
      }));
    }),

  skips: s.skips.use(withStore).handler(({ context }) =>
    skillsCall('skill skips read failed', async () => ({
      skipped: await listSkippedSkills(context.store),
    })),
  ),

  skip: s.skip
    .use(withStore)
    .handler(({ context, input }) => setSkipped(context.store, input.name, true)),

  unskip: s.unskip
    .use(withStore)
    .handler(({ context, input }) => setSkipped(context.store, input.name, false)),

  bindings: s.bindings.use(withStore).handler(({ context, input }) =>
    skillsCall('skill bindings read failed', async () => {
      const doc = await getSkillBindings(context.store, parseBindingsKind(input.kind));
      if (!input.scope) return doc;
      const target = parseBindingTarget(input.scope, input.scopeId ?? null);
      return { ...target, bindings: bindingsAt(doc, target.scope, target.scopeId) };
    }),
  ),

  putBindings: s.putBindings.use(withStore).handler(({ context, input }) => {
    // An empty or unparseable body reaches the handler as undefined.
    if (input.body === undefined) throw apiError('invalid_request', 'body must be JSON');
    return skillsCall('skill bindings write failed', async () => {
      const kind = parseBindingsKind(input.query.kind);
      const target = parseBindingTarget(input.query.scope ?? null, input.query.scopeId ?? null);
      const changes = parseBindingChanges(input.body, kind);
      return {
        ...target,
        bindings: await putSkillBindings(context.store, target, changes, kind),
      };
    });
  }),

  resolve: s.resolve.use(withStore).handler(({ context, input }) => {
    const pick = (v: string | undefined): string | undefined => v || undefined;
    const q = {
      repo: pick(input.repo),
      projectKey: pick(input.projectKey),
      workspaceId: pick(input.workspaceId),
      boxId: pick(input.boxId),
      ownerUserId: pick(input.ownerUserId) ?? context.userId ?? undefined,
    };
    const bad =
      (q.projectKey && scopeIdProblem('project', q.projectKey)) ||
      (q.workspaceId && scopeIdProblem('workspace', q.workspaceId)) ||
      (q.boxId && scopeIdProblem('box', q.boxId)) ||
      (q.repo && q.repo.length > 1024 ? 'repo is too long' : null);
    if (bad) throw apiError('invalid_request', bad);
    const kind = parseBindingsKind(input.kind);
    return skillsCall('skill set preview failed', () =>
      previewSkillSet(
        context.store,
        {
          ...(q.repo ? { repo: q.repo } : {}),
          ...(q.projectKey ? { projectKey: q.projectKey } : {}),
          ...(q.workspaceId ? { workspaceId: q.workspaceId } : {}),
          ...(q.boxId ? { boxId: q.boxId } : {}),
          ...(q.ownerUserId ? { ownerUserId: q.ownerUserId } : {}),
        },
        kind,
      ),
    );
  }),
});

function setSkipped(
  store: NonNullable<typeof globalThis.__AGENTBOX_HUB_CUSTODY>,
  name: string,
  skip: boolean,
) {
  return skillsCall('skill skip write failed', async () => {
    const res = await setSkillSkipped(store, name, skip);
    // A box holding a newly skipped skill counts as behind: sync it so it drops it.
    if (res.changed) {
      if (skip) globalThis.__AGENTBOX_HUB_BACKEND?.skillsChanged([name]);
      else globalThis.__AGENTBOX_HUB_BACKEND?.skillUnskipped(name);
    }
    return res;
  });
}
