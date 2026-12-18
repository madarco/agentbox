// The system procedures: the hub's build and bake status, liveness, the agent
// and provider catalogs and provider setup, remote-docker hosts, fleet prune,
// the custody manifest and the git settings. Served at /api/v1/... and
// /api/rpc/system/* (lib/orpc-handlers.ts).
//
// Nothing here is organization-scoped: every one of these reads and writes the
// machine's own files under ~/.agentbox (config, secrets.env, prepared state,
// host aliases, custody, git accounts), which stay hub-wide.
import { apiError, type ApiErrorCode } from '@agentbox/hub-api';
import { actionErrorCode } from '@/lib/envelope';
import { hubProfile } from '@/lib/auth-config';
import type { HubBackend } from '@/lib/boxes/backend-types';
import { hub } from '@/lib/orpc';
import { markDefaultProvider } from './provider-default';
import { systemView } from './system-view';
import { custodyAddressProblem, slotCustody } from '@agentbox/core';
import { custodyListableByMember, normalizeCustodyPrefix } from './custody-path';
import { isRoleHigherOrEqual } from '@/lib/permissions';
import { custodySlotFor } from './custody-slots';
import { answerBench, answerStar, promptsFor } from './prompts';
import {
  describeBoxInstructions,
  setBoxInstructions,
  type BoxInstructionsError,
} from '../../(user)/lib/box-instructions';

/** Mutations and host reads need the in-process host backend; the Postgres/plane path answers 503. */
const withBackend = hub.middleware(async ({ next }) => {
  const backend: HubBackend | undefined = globalThis.__AGENTBOX_HUB_BACKEND;
  if (!backend)
    throw apiError('backend_unavailable', 'hub backend unavailable (run the hub server)');
  return next({ context: { backend } });
});

/** The routes that read their body with `readJson` told an unparseable body from an absent one. */
const jsonBody = hub.middleware(async ({ context, next }) => {
  if (context.invalidJsonBody) {
    throw apiError('invalid_request', 'body is not valid JSON');
  }
  return next();
});

// A community provider has credentials to set and (often) a base to bake, so an
// unknown name is not refused here: only its SHAPE is checked, and the backend
// resolves it against the plugin registry (which stays out of the Next bundle).
// Every built-in name has this shape too.
const PROVIDER_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** Checked before the backend, as the hand-written routes did. */
const providerId = hub.middleware(async ({ next }, input: unknown) => {
  const id = (input as { params?: { id?: unknown } } | undefined)?.params?.id;
  const value = typeof id === 'string' ? id : '';
  if (!PROVIDER_ID_RE.test(value)) throw apiError('invalid_request', `unknown provider: ${value}`);
  return next();
});

/** By name: the hub server may hold another bundle's copy of the class. */
function boxInstructionsRefusal(err: unknown): never {
  if (err instanceof Error && err.name === 'BoxInstructionsError') {
    throw apiError((err as BoxInstructionsError).code, err.message);
  }
  throw apiError('internal', err instanceof Error ? err.message : String(err));
}

/** A backend action's error: 404 for a missing resource, else 409 (as failFromAction). */
const actionError = (error: string) => apiError(actionErrorCode(error), error);

type Settled<T> = { ok: true; value: T } | { ok: false; code: ApiErrorCode; error: string };

/** A settings call: its refusal answers with its own code, a throw with `internal` and its message. */
async function settle<T>(run: () => Promise<Settled<T>>): Promise<T> {
  let r: Settled<T>;
  try {
    r = await run();
  } catch (e) {
    throw apiError('internal', e instanceof Error ? e.message : String(e));
  }
  if (!r.ok) throw apiError(r.code, r.error);
  return r.value;
}

/** A body the backend parses itself: absent reads as `{}`, as `readJson` gave it. */
const rawBody = (input: unknown): unknown => (input === undefined ? {} : input);

/** A query value as `URLSearchParams.get` gave it: the first of a repeated key. */
function queryValue(input: unknown, key: string): string | undefined {
  const v = (input as Record<string, unknown> | undefined)?.[key];
  const first = Array.isArray(v) ? (v as unknown[])[0] : v;
  return typeof first === 'string' ? first : undefined;
}

// The agents built into this release, for a hub with no host scope (the
// Postgres / hosted-plane read path, which carries no registry code). Mirrors
// @agentbox/core's BUILTIN_AGENT_KINDS: a value import of an @agentbox/*
// package pulls it into the Next bundle. `installed` is omitted, which clients
// read as unknown, not as "no".
const FALLBACK_AGENTS: readonly { id: string; label: string }[] = [
  { id: 'claude', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'pi', label: 'Pi' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'openclaw', label: 'OpenClaw' },
];

const s = hub.system;

export const systemRouter = hub.system.router({
  info: s.info.handler(() => systemView(globalThis.__AGENTBOX_HUB_BACKEND ?? null)),

  health: s.health.handler(() => ({
    ok: true as const,
    apiVersion: 'v1',
    // The hub runs the CLI's version (inherited via AGENTBOX_CLI_VERSION at spawn);
    // apps/hub's own package.json is a 0.0.0 placeholder, so don't read that.
    version: process.env.AGENTBOX_CLI_VERSION ?? 'dev',
    profile: hubProfile(),
  })),

  // Registry-driven: the catalog is read in the custom server's scope and handed
  // across the `__AGENTBOX_HUB_SYSTEM` seam (the registry lives behind
  // @agentbox/sandbox-core, which a route cannot import in the standalone build).
  agents: s.agents.handler(() => {
    const sys = globalThis.__AGENTBOX_HUB_SYSTEM;
    return { agents: sys ? sys.agents() : [...FALLBACK_AGENTS] };
  }),

  // A remote hub / no in-process backend reports `supported: false`.
  openTargets: s.openTargets.handler(async () => {
    const backend = globalThis.__AGENTBOX_HUB_BACKEND;
    return backend ? await backend.openTargets() : { supported: false, targets: null };
  }),

  prompts: s.prompts.handler(({ context }) =>
    promptsFor(isRoleHigherOrEqual(context.role, 'admin')),
  ),

  answerPrompt: s.answerPrompt.use(jsonBody).handler(async ({ context, input }) => {
    const canManage = isRoleHigherOrEqual(context.role, 'admin');
    if (!canManage) {
      throw apiError('forbidden', 'only an owner or admin answers the hub prompts');
    }
    try {
      if (input.prompt === 'star') await answerStar();
      else await answerBench(input.answer === 'yes');
    } catch (e) {
      throw apiError(
        'internal',
        `the answer could not be saved: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    return promptsFor(canManage);
  }),

  prune: s.prune
    .use(withBackend)
    .use(jsonBody)
    .handler(async ({ context, input }) => {
      const view = await context.backend.pruneFleet(
        input ? { all: input.all, dryRun: input.dryRun, provider: input.provider } : {},
        context.tenant,
      );
      if (view.kind === 'error') throw apiError('conflict', view.error);
      return view;
    }),

  providers: {
    // `?freshness=1` computes base-image staleness (loads provider code, hashes
    // the build context) and `?hosts=expand` lists each remote-docker host as its
    // own `docker:<alias>` row; both only on the in-process host backend. The
    // default path reads the topology-agnostic state.
    list: s.providers.list.handler(async ({ input }) => {
      const wantsFreshness = queryValue(input, 'freshness') === '1';
      const wantsHosts = queryValue(input, 'hosts') === 'expand';
      const backend = globalThis.__AGENTBOX_HUB_BACKEND;
      if ((wantsFreshness || wantsHosts) && backend) {
        const listed = await backend.providersWithFreshness({
          expandRemoteDockerHosts: wantsHosts,
        });
        return { providers: await markDefaultProvider(listed) };
      }
      // The rows the full dashboard state would carry, without building the rest
      // of it (every box and project) to read them.
      if (backend) return { providers: await markDefaultProvider(await backend.providers()) };
      // Imported here: lib/boxes/source.ts is server-only, and every module that
      // loads the router (tests included) would otherwise load it too.
      const { getDashboardData } = await import('@/lib/boxes/source');
      const { providers } = await getDashboardData();
      return { providers: await markDefaultProvider(providers) };
    }),

    // Credential problems (unknown provider, rejected token) are the client's
    // input: 400, never a 5xx. The answer never echoes a secret.
    credentials: s.providers.credentials
      .use(providerId)
      .use(withBackend)
      .handler(async ({ context, input }) => {
        const res = await context.backend.setProviderCredentials(input.params.id, input.body);
        if (!res.ok) throw apiError('invalid_request', res.error);
        return { ok: true as const };
      }),

    // Advisory: the backend answers `rebakeRequired: false` rather than failing.
    sizeCheck: s.providers.sizeCheck
      .use(providerId)
      .use(withBackend)
      .handler(async ({ context, input }) => {
        const { size, location, agent, projectId } = input.body;
        const where = location?.trim();
        return context.backend.checkProviderSize(input.params.id, size ?? '', {
          ...(where ? { location: where } : {}),
          ...(agent?.trim() ? { agent: agent.trim() } : {}),
          ...(projectId?.trim() ? { projectId: projectId.trim(), tenant: context.tenant } : {}),
        });
      }),

    // A precheck failure (docker daemon down, missing credentials) is a 409.
    prepare: s.providers.prepare
      .use(providerId)
      .use(withBackend)
      .handler(async ({ context, input }) => {
        const b = input.body;
        const res = await context.backend.prepareProvider(
          input.params.id,
          b
            ? {
                force: b.force,
                agentSettings:
                  b.agentSettings && Object.keys(b.agentSettings).length > 0
                    ? b.agentSettings
                    : undefined,
                agents: b.agents && b.agents.length > 0 ? b.agents : undefined,
                build: b.build,
                size: b.size,
                location: b.location,
                name: b.name,
              }
            : {},
        );
        if (!res.ok) throw actionError(res.error);
        return { jobId: res.jobId };
      }),
  },

  hosts: {
    list: s.hosts.list
      .use(withBackend)
      .handler(async ({ context }) => ({ hosts: await context.backend.listRemoteDockerHosts() })),

    // A POST may carry `connection` (the sender's `ssh -G` expansion) and
    // `identity` (a private key minted FOR this hub): how a PC shares one of its
    // engines with a control box, which has neither its ~/.ssh/config nor its
    // agent. The probe then runs with that key, so a 201 means THIS machine can
    // reach the engine. No image bake here (minutes); the image builds on first
    // create, or via POST /hosts/{alias}/bake.
    add: s.hosts.add.use(withBackend).handler(async ({ context, input }) => {
      const c = input.connection;
      const connection = c
        ? {
            host: c.host.trim(),
            ...(c.user !== undefined ? { user: c.user.trim() } : {}),
            ...(c.port !== undefined ? { port: c.port } : {}),
          }
        : undefined;
      const res = await context.backend.addRemoteDockerHost(input.alias, input.ssh.trim(), {
        default: input.default,
        ...(connection ? { connection } : {}),
        ...(input.identity ? { identity: input.identity } : {}),
      });
      if (!res.ok) {
        // "already exists" is a conflict; an unreachable host or missing docker
        // is the client's input.
        if (/already exists/i.test(res.error)) throw apiError('conflict', res.error);
        throw apiError('invalid_request', res.error);
      }
      return { ok: true as const };
    }),

    // Local record only: the remote machine and its containers are untouched.
    // Answers the boxes created against the alias (now unreachable).
    remove: s.hosts.remove.use(withBackend).handler(async ({ context, input }) => {
      // The backend remove is idempotent; a genuinely unknown alias is a 404.
      const hosts = await context.backend.listRemoteDockerHosts();
      if (!hosts.some((h) => h.alias === input.alias)) {
        throw apiError('not_found', `unknown host alias ${input.alias}`);
      }
      const res = await context.backend.removeRemoteDockerHost(input.alias);
      if (!res.ok) throw apiError('conflict', res.error);
      return { ok: true as const, boxesAffected: res.boxesAffected };
    }),

    bake: s.hosts.bake.use(withBackend).handler(async ({ context, input }) => {
      const res = await context.backend.bakeRemoteDockerHost(input.alias);
      if (!res.ok) throw actionError(res.error);
      return { jobId: res.jobId };
    }),
  },

  custody: {
    // Metadata only: values never leave the store. A hub with no custody (no
    // admin token, the localhost profile) is not an error: the page shows why.
    list: s.custody.list.handler(async ({ context, input }) => {
      const custody = globalThis.__AGENTBOX_HUB_CUSTODY;
      if (!custody) return { enabled: false, entries: [] };
      const raw = queryValue(input, 'prefix');
      let prefix: string | undefined;
      if (raw) {
        const norm = normalizeCustodyPrefix(raw);
        if (!norm.ok) {
          throw apiError('invalid_request', 'prefix must be a custody scope or scope/subject');
        }
        prefix = norm.path;
      }
      try {
        // The caller's own slots show under the names it uses (`agents/...`).
        const slot = await custodySlotFor(context);
        const refused = prefix ? custodyAddressProblem(prefix, slot) : null;
        if (refused) throw apiError('forbidden', refused);
        const entries = await slotCustody(custody, slot).list(prefix);
        return {
          enabled: true,
          entries: isRoleHigherOrEqual(context.role, 'admin')
            ? entries
            : entries.filter((e) => custodyListableByMember(e.path)),
        };
      } catch (err) {
        throw apiError('internal', err instanceof Error ? err.message : 'custody list failed');
      }
    }),
  },

  settings: {
    gitIdentity: s.settings.gitIdentity
      .use(withBackend)
      .handler(({ context }) => context.backend.getHubGitIdentity()),

    setGitIdentity: s.settings.setGitIdentity
      .use(withBackend)
      .use(jsonBody)
      .handler(({ context, input }) =>
        settle(() => context.backend.setHubGitIdentity(rawBody(input))),
      ),

    // The caller's own, so no backend: a file on this machine, read and
    // written for the person the gate stamped (box-instructions.ts says whose).
    boxInstructions: s.settings.boxInstructions.handler(({ context }) =>
      describeBoxInstructions(context).catch(boxInstructionsRefusal),
    ),

    setBoxInstructions: s.settings.setBoxInstructions
      .use(jsonBody)
      .handler(({ context, input }) =>
        setBoxInstructions(context, input.text).catch(boxInstructionsRefusal),
      ),

    gitAccess: s.settings.gitAccess
      .use(withBackend)
      .handler(({ context }) =>
        settle(async () => ({ ok: true as const, value: await context.backend.getGitAccess() })),
      ),

    gitAccounts: s.settings.gitAccounts
      .use(withBackend)
      .handler(({ context }) =>
        settle(async () => ({ ok: true as const, value: await context.backend.listGitAccounts() })),
      ),

    addGitAccount: s.settings.addGitAccount
      .use(withBackend)
      .use(jsonBody)
      .handler(({ context, input }) =>
        settle(() => context.backend.addGitAccount(rawBody(input), context.userId)),
      ),

    checkGitAccount: s.settings.checkGitAccount
      .use(withBackend)
      .use(jsonBody)
      .handler(({ context, input }) =>
        settle(() => context.backend.checkGitAccountToken(rawBody(input))),
      ),

    // `?owner=` removes only that owner; the account goes with its last owner.
    removeGitAccount: s.settings.removeGitAccount
      .use(withBackend)
      .handler(({ context, input }) =>
        settle(() =>
          context.backend.removeGitAccount(
            input.params.host,
            input.params.login,
            queryValue(input.query, 'owner'),
          ),
        ),
      ),

    startGitAccountLogin: s.settings.startGitAccountLogin
      .use(withBackend)
      .use(jsonBody)
      .handler(({ context, input }) =>
        settle(() => context.backend.startGitAccountLogin(rawBody(input), context.userId)),
      ),

    gitAccountLogin: s.settings.gitAccountLogin
      .use(withBackend)
      .handler(({ context, input }) =>
        settle(() => context.backend.getGitAccountLogin(input.session)),
      ),

    cancelGitAccountLogin: s.settings.cancelGitAccountLogin
      .use(withBackend)
      .handler(({ context, input }) =>
        settle(() => context.backend.cancelGitAccountLogin(input.session)),
      ),
  },
});
