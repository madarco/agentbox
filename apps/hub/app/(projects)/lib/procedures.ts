// The projects procedures: the project registry (list, register or create,
// unregister, branches, seed status, bot backups and restore, the create
// preflight), the checkouts registry and the project checkpoint store. Served
// at /api/v1/{projects,checkouts,checkpoints}/* and /api/rpc/projects/*.
//
// Everything here is host state in files under ~/.agentbox (the project and
// checkouts registries, checkpoint manifests): hub-wide by design, so nothing
// reads `context.tenant` — except multi-repo projects and repo projects
// registered by URL, records the hub owns, which carry their organization and
// are read and written under it.
import type { TenantScope } from '@agentbox/core';
import { apiError, type CreatePreflight } from '@agentbox/hub-api';
import { actionErrorCode } from '@/lib/envelope';
import { backendOrNull, readState } from '@/lib/api-state';
import { redactProjectsForRole } from '@/lib/box-redaction';
import { hub, requireRole } from '@/lib/orpc';
import { isRoleHigherOrEqual } from '@/lib/permissions';
import { DEVICE_ID_HEADER } from '@/lib/peer';
import type { RequestActor } from '@/lib/request-actor';
import { isMultiRepoProjectId } from './multi-repo-id';
import { restoreCreateInput } from './restore-create';
import { resolveCreateOwner } from '../../(boxes)/lib/box-owner';
import { getProjectSeedStatus, seedSlugsFor } from './seed-status';

const BACKEND_UNAVAILABLE = 'hub backend unavailable (run the hub server)';

/** The in-process host backend; the Postgres/plane path has none and answers 503. */
const withBackend = hub.middleware(async ({ next }) => {
  const backend = backendOrNull();
  if (!backend) throw apiError('backend_unavailable', BACKEND_UNAVAILABLE);
  return next({ context: { backend } });
});

/** An unparseable body (dropped by `restRoute`) answers before its own checks. */
const rejectInvalidJson = hub.middleware(async ({ context, next }) => {
  if (context.invalidJsonBody) {
    throw apiError('invalid_request', 'body is not valid JSON');
  }
  return next();
});

/** A backend refusal as the hand-written routes mapped it: not found, else conflict. */
function actionError(error: string) {
  return apiError(actionErrorCode(error), error);
}

async function projectExists(id: string, tenant: TenantScope): Promise<boolean> {
  const { projects } = await readState({ tenant });
  return projects.some((p) => p.id === id);
}

/**
 * The multi-repo routes on a repo project: 400 with `why` (it is a project, just
 * not one whose repos or file the hub keeps); an unknown id falls through to 404.
 */
async function refuseRepoProject(id: string, tenant: TenantScope, why: string): Promise<void> {
  if (isMultiRepoProjectId(id)) return;
  if (await projectExists(id, tenant)) throw apiError('invalid_request', why);
  throw apiError('not_found', `unknown project ${id}`);
}

/** Who may list the hub machine's folders: a person or the owner's key, never an enrolled PC. */
const HOST_BROWSERS: ReadonlySet<RequestActor['kind']> = new Set([
  'session',
  'hub-token',
  'api-key',
  'open',
]);
const hostBrowser = hub.middleware(async ({ context, next }) => {
  if (!HOST_BROWSERS.has(context.actor.kind)) {
    throw apiError(
      'forbidden',
      "listing the hub's folders needs a signed-in admin or owner, the hub token or the API key (a device token is refused)",
    );
  }
  return next();
});

const p = hub.projects;

export const projectsRouter = hub.projects.router({
  list: p.list.handler(async ({ context }) => {
    const { projects } = await readState({ tenant: context.tenant });
    return { projects: redactProjectsForRole(projects, context.role) };
  }),

  add: p.add
    .use(withBackend)
    .use(rejectInvalidJson)
    .handler(async ({ context: { backend }, input }) => {
      const res =
        'path' in input
          ? await backend.addProject(input.path)
          : await backend.createProject({ parent: input.parent, name: input.name, git: input.git });
      if (!res.ok) throw apiError('invalid_request', res.error);
      // The folder is on this hub's disk: record it in the checkouts registry.
      // Bookkeeping, so never fail (or slow) the registration over it.
      void backend.recordLocalCheckouts([res.path]).catch(() => {});
      return { ok: true as const, id: res.id, path: res.path };
    }),

  remove: p.remove.use(withBackend).handler(async ({ context: { backend, tenant }, input }) => {
    // The backend's remove is idempotent (ok even when nothing was registered),
    // so an unknown id is answered 404 here.
    if (!(await projectExists(input.id, tenant))) {
      const linked = isMultiRepoProjectId(input.id)
        ? null
        : await backend.multiRepoProjectOfFolderId(input.id, tenant).catch(() => null);
      throw apiError(
        'not_found',
        linked
          ? `project ${input.id} is the folder of the multi-repo project ${linked.name} (${linked.id}); delete that project instead`
          : `unknown project ${input.id}`,
      );
    }
    if (isMultiRepoProjectId(input.id)) {
      const { boxes } = await readState({ tenant });
      if (boxes.some((b) => b.projectId === input.id)) {
        throw apiError('conflict', 'project has boxes; delete them first');
      }
      if (!(await backend.removeMultiRepoProject(input.id, tenant))) {
        throw apiError('not_found', `unknown project ${input.id}`);
      }
      return { ok: true as const };
    }
    // A repo registered by URL: the record goes once the project lists no box
    // (same message as the folder registry's refusal below).
    if (await backend.repoProjectExists(input.id, tenant)) {
      const { boxes } = await readState({ tenant });
      if (boxes.some((b) => b.projectId === input.id)) {
        throw apiError('conflict', 'project has boxes; delete them first');
      }
      await backend.removeRepoProject(input.id, tenant);
      return { ok: true as const };
    }
    const res = await backend.removeProject(input.id);
    if (!res.ok) throw actionError(res.error);
    return { ok: true as const };
  }),

  get: p.get.handler(async ({ context, input }) => {
    const { projects } = await readState({ tenant: context.tenant });
    const project = projects.find((x) => x.id === input.id);
    if (!project) throw apiError('not_found', `unknown project ${input.id}`);
    return redactProjectsForRole([project], context.role)[0]!;
  }),

  createMultiRepo: p.createMultiRepo
    .use(withBackend)
    .use(rejectInvalidJson)
    .handler(async ({ context, input }) => {
      // Like `PUT /checkouts`: a PC on its own device token links its own folders only.
      const device = (context.headers.get(DEVICE_ID_HEADER) ?? '').trim();
      if (input.host && device && device !== input.host.machineId) {
        throw apiError('forbidden', 'a device can only link its own folders');
      }
      const res = await context.backend.createMultiRepoProject(input, context.tenant);
      if (!res.ok) throw apiError(res.code, res.error);
      return { project: res.project, created: res.created };
    }),

  registerRepo: p.registerRepo
    .use(withBackend)
    .use(rejectInvalidJson)
    .handler(async ({ context, input }) => {
      const res = await context.backend.registerRepoProject(input, context.tenant);
      if (!res.ok) throw apiError('invalid_request', res.error);
      return { project: res.project, created: res.created };
    }),

  putRepos: p.putRepos
    .use(withBackend)
    .use(rejectInvalidJson)
    .handler(async ({ context, input: { params, body } }) => {
      await refuseRepoProject(params.id, context.tenant, "a repo project's repo is its own");
      const res = await context.backend.setMultiRepoProjectRepos(
        params.id,
        body.repos,
        context.tenant,
      );
      if (!res.ok) throw apiError(res.code, res.error);
      return res.project;
    }),

  // Admin only (access-policy): an agentbox.yaml can carry environment values.
  getConfig: p.getConfig.use(withBackend).handler(async ({ context, input }) => {
    await refuseRepoProject(
      input.id,
      context.tenant,
      "a repo project's agentbox.yaml is the one committed in its repo",
    );
    const cfg = await context.backend.getProjectConfig(input.id, context.tenant);
    if (!cfg) throw apiError('not_found', `unknown project ${input.id}`);
    return cfg;
  }),

  putConfig: p.putConfig
    .use(withBackend)
    .use(rejectInvalidJson)
    .handler(async ({ context, input: { params, body } }) => {
      await refuseRepoProject(
        params.id,
        context.tenant,
        "a repo project's agentbox.yaml is the one committed in its repo",
      );
      const res = await context.backend.setProjectConfig(params.id, body.config, context.tenant);
      if (!res.ok) throw apiError(res.code, res.error);
      return {
        config: res.config,
        ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
        warnings: res.warnings,
        ...(res.repos ? { repos: res.repos } : {}),
      };
    }),

  bots: p.bots.use(withBackend).handler(async ({ context: { backend, tenant }, input }) => {
    const res = await backend.listBots(input.id, tenant);
    if (!res.ok) throw apiError('not_found', res.error);
    return { bots: res.bots };
  }),

  restore: p.restore
    .use(withBackend)
    .use(rejectInvalidJson)
    .handler(async ({ context, input }) => {
      const { backend, tenant } = context;
      const prepared = await backend.prepareRestore(input.params.id, input.body, tenant);
      if (!prepared.ok) throw actionError(prepared.error);
      // A backup records no owner: the restored bot is the caller's.
      const owner = await resolveCreateOwner({
        caller: { userId: context.userId, organizationId: context.organizationId },
      });
      const created = await backend.create(restoreCreateInput(prepared), undefined, tenant, owner);
      if (!created.ok) throw actionError(created.error);
      return {
        jobId: created.jobId,
        name: prepared.name,
        workspace: prepared.workspace,
        provider: prepared.provider,
        bot: prepared.bot,
        stamp: prepared.stamp,
        agent: prepared.agent,
        files: prepared.files,
        ...(prepared.persistent !== undefined ? { persistent: prepared.persistent } : {}),
      };
    }),

  branches: p.branches.use(withBackend).handler(async ({ context: { backend, tenant }, input }) => {
    if (!(await projectExists(input.id, tenant))) {
      throw apiError('not_found', `unknown project ${input.id}`);
    }
    const res = await backend.listBranches(input.id, tenant);
    if (!res.ok) throw apiError('invalid_request', res.error);
    return { current: res.current, branches: res.branches };
  }),

  browse: p.browse
    .use(requireRole('admin'))
    .use(hostBrowser)
    .use(withBackend)
    .handler(async ({ context, input }) => {
      const res = await context.backend.browseDir(input.path, {
        outsideHome: isRoleHigherOrEqual(context.role, 'owner'),
      });
      if (!res.ok) throw apiError(res.forbidden ? 'forbidden' : 'invalid_request', res.error);
      return { path: res.path, parent: res.parent, entries: res.entries };
    }),

  createPreflight: p.createPreflight
    .use(withBackend)
    .use(rejectInvalidJson)
    .handler(async ({ context: { backend, tenant }, input }) => {
      // `prompts` is typed `unknown[]` on the backend to keep @agentbox/core out
      // of the Next bundle; the output schema checks the shape.
      const res = await backend.createPreflight(
        { ...input.body, projectId: input.params.id },
        tenant,
      );
      return res as CreatePreflight;
    }),

  // Reads only, so it answers on every topology; a hub that is not a control
  // box (no custody store) says `custodyAvailable: false`.
  seed: p.seed.handler(async ({ context, input }) => {
    const { projects } = await readState({ tenant: context.tenant });
    const project = projects.find((x) => x.id === input.id);
    if (!project) throw apiError('not_found', `unknown project ${input.id}`);
    return getProjectSeedStatus(
      project.custodySlugs ?? seedSlugsFor(project),
      context.tenant.organizationId,
    );
  }),

  checkouts: {
    // Host-machine state, like workspaces: the hosted/Postgres path holds none,
    // and says so before it reads the query.
    list: p.checkouts.list
      .use(async ({ next }, _input, output) =>
        backendOrNull() ? next() : output({ checkouts: [] }),
      )
      .handler(async ({ input }) => {
        try {
          return { checkouts: await backendOrNull()!.listCheckouts(input) };
        } catch (e) {
          // An unreadable or corrupt registry file: say so, never answer "empty".
          throw apiError('internal', e instanceof Error ? e.message : String(e));
        }
      }),

    report: p.checkouts.report
      .use(withBackend)
      .use(rejectInvalidJson)
      .handler(async ({ context, input }) => {
        // A PC on its own device token reports its own checkouts only: routing
        // hands a box's files to whichever machine the registry names, so one PC
        // must not be able to claim another PC's repos. server.ts sets the header
        // from the verified token (a client-supplied copy is stripped).
        const device = (context.headers.get(DEVICE_ID_HEADER) ?? '').trim();
        if (device && device !== input.machineId) {
          throw apiError('forbidden', 'a device can only report its own checkouts');
        }
        // A member reports from their computer's device token, never from a
        // session that names any machine id it likes.
        if (!device && !isRoleHigherOrEqual(context.role, 'admin')) {
          throw apiError('forbidden', "checkouts are reported by the computer's device token");
        }
        const res = await context.backend.reportCheckouts({
          machineId: input.machineId,
          label: input.label,
          entries: input.entries,
          removed: input.removed ?? [],
        });
        if (!res.ok) throw apiError('internal', res.error);
        return { checkouts: res.checkouts };
      }),
  },

  checkpoints: {
    list: p.checkpoints.list.use(withBackend).handler(async ({ context, input }) => {
      const { backend } = context;
      const { global, ...scope } = input;
      if (global === '1') return backend.listCheckpoints({ global: true }, context.tenant);
      try {
        return await backend.listCheckpoints(scope, context.tenant);
      } catch (err) {
        throw actionError(err instanceof Error ? err.message : String(err));
      }
    }),

    remove: p.checkpoints.remove.use(withBackend).handler(async ({ context, input }) => {
      const res = await context.backend.removeCheckpoint(input.query, context.tenant);
      if (!res.ok) throw actionError(res.error);
      return res;
    }),

    setDefault: p.checkpoints.setDefault
      .use(withBackend)
      .use(rejectInvalidJson)
      .handler(async ({ context: { backend }, input }) => {
        const res = await backend.setCheckpointDefault(input);
        if (!res.ok) throw actionError(res.error);
        return res;
      }),
  },
});
