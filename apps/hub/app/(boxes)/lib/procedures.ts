// The boxes and jobs procedures. Served at /api/v1/{boxes,jobs}/* and
// /api/rpc/{boxes,jobs}/*.
//
// Inputs arrive as sent (see packages/hub-api/src/boxes.ts): `input.ts` checks a
// body where the route always did, between its other refusals, so the first
// answer of a request with several problems never changes.
import { recordLoginRefused } from './login-refused';
import { PEER_LOOPBACK_HEADER } from '@/lib/peer';
import {
  apiError,
  type AgentState,
  type BoxPerf,
  type JobListRow,
  type JobRow,
} from '@agentbox/hub-api';
import { DEFAULT_MIN_TOKENS } from '@/app/(benchmarks)/lib/perf-turns';
import { minTokensParam, perfWindow, storeError } from '@/app/(benchmarks)/lib/window';
import { copyBoxBindingsWhenCreated } from '@/app/(skills)/lib/skill-bindings';
import { boxSkillsStatus } from '@/app/(skills)/lib/skill-boxes';
import { CUSTODY_UNAVAILABLE, skillsErrorParts } from '@/app/(skills)/lib/http';
import { backendOrNull, readState } from '@/lib/api-state';
import { redactBoxesForRole, redactBoxForRole } from '@/lib/box-redaction';
import type { AssignJobView, BoxOpResult, HubBackend } from '@/lib/boxes/backend-types';
import { can } from '@/lib/authz';
import { userNames } from '../../(iam)/lib/people';
import type { Box } from '@/lib/boxes/types';
import { actionErrorCode } from '@/lib/envelope';
import { adminProcedure, hub, memberProcedure, type HubRpcContext } from '@/lib/orpc';
import { DEVICE_ID_HEADER } from '@/lib/peer';
import { isRoleHigherOrEqual, MEMBERS_CREATE_BOXES } from '@/lib/permissions';
import { timelineMeta } from '@/lib/timeline-actor';
import { cloneCreateInput } from './clone-create';
import { resolveCreateOwner, withOwnerViews, type OwnerCaller } from './box-owner';
import { stampForTasks } from '../../(workspaces)/lib/task-dispatch';
import {
  AGENTS,
  GIT_OPS,
  isGitOp,
  isLifecycleAction,
  LIFECYCLE_ACTIONS,
  parseBoxBackup,
  parseCheckpointCreate,
  parseCloneBox,
  parseCreateBox,
  parseGitBranch,
  parseGitCheckout,
  parseGitPull,
  parseGitPush,
  parseGitPushHost,
  parseLoginCode,
  parseOpenIn,
  parseRenameBox,
  parseServiceRestart,
  type Parsed,
} from './input';
import { loginForRole } from './job-login';
import { resolveBoxRefView } from './resolve';
import { parseVncTtl } from './vnc-link';
import { withReassignState } from './reassign-view';

const BACKEND_UNAVAILABLE = 'hub backend unavailable (run the hub server)';

/** The in-process host backend; the Postgres/plane path has none and answers 503. */
function requireBackend(): HubBackend {
  const backend = backendOrNull();
  if (!backend) throw apiError('backend_unavailable', BACKEND_UNAVAILABLE);
  return backend;
}

/**
 * The backend, for a route that acts on box `id`. Another organization's box
 * does not exist for the caller, and answers as the backend answers one it has
 * never heard of.
 */
async function backendForBox(context: HubRpcContext, id: string): Promise<HubBackend> {
  const backend = requireBackend();
  if (!(await backend.boxInOrganization(id, context.tenant))) {
    throw apiError('not_found', `box ${id} not found`);
  }
  return backend;
}

/** The state as the caller's organization sees it. */
const stateFor = (context: HubRpcContext, opts?: { live?: boolean }) =>
  readState({ ...opts, tenant: context.tenant });

/** A backend refusal as the hand-written routes mapped it: not found, else conflict. */
function refusal(error: string, details?: unknown) {
  return apiError(actionErrorCode(error), error, details);
}

/** The parsed body, or its own refusal. */
function valueOf<T>(parsed: Parsed<T>): T {
  if (!parsed.ok) throw apiError('invalid_request', parsed.message, parsed.details);
  return parsed.value;
}

/** The body as the routes' `readJson()` read it: absent is `{}`, unparseable refused. */
function bodyOf(context: HubRpcContext, body: unknown): unknown {
  if (context.invalidJsonBody) throw apiError('invalid_request', 'body is not valid JSON');
  return body === undefined ? {} : body;
}

/**
 * An in-flight create is a `job:` row with no container behind it: a clear 409
 * instead of the backend's 404, which would contradict the list.
 */
function refuseJobRow(id: string, what: string, withJobId = true): void {
  if (!id.startsWith('job:')) return;
  throw apiError(
    'conflict',
    `box ${id} is still being created; ${what}`,
    withJobId ? { jobId: id.slice('job:'.length) } : undefined,
  );
}

/** A repeated query key arrives as an array; `URLSearchParams.get` took the first. */
function queryParam(query: object | undefined, key: string): string | undefined {
  const v = (query as Record<string, unknown> | undefined)?.[key];
  const first: unknown = Array.isArray(v) ? v[0] : v;
  // A typed RPC caller sends a number where a URL has its digits.
  if (typeof first === 'number') return String(first);
  return typeof first === 'string' ? first : undefined;
}

const metaOf = (context: HubRpcContext, backend: HubBackend) =>
  timelineMeta({ headers: context.headers }, backend);

/** The response carries a live credential in its URL. */
function neverCache(context: HubRpcContext): void {
  context.resHeaders?.set('cache-control', 'no-store');
}

const read = memberProcedure;
/** Box writes: any member of the box's organization (lib/authz.ts). */
const write = memberProcedure;
/** Creating a box (create, clone): admins until MEMBERS_CREATE_BOXES. */
const creator = MEMBERS_CREATE_BOXES ? memberProcedure : adminProcedure;

const ownerCaller = (context: HubRpcContext): OwnerCaller => ({
  userId: context.userId,
  organizationId: context.organizationId,
});

/**
 * Whether a signed-in caller may name `machineId` as the PC a box is built for:
 * only one of their own enrolled computers. A device caller's id is forced
 * above; an operator key keeps naming its machine as before.
 */
function mayNameMachine(context: HubRpcContext, machineId: string): boolean {
  if (context.actor.kind !== 'session' || !context.userId) return true;
  // A hub without enrolled computers has no machine anyone could own.
  if (!globalThis.__AGENTBOX_HUB_DEVICES) return true;
  const device = globalThis.__AGENTBOX_HUB_DEVICES
    ?.list()
    .find((d) => d.id === machineId && d.revokedAt === null);
  return device?.userId === context.userId;
}

/** Boxes as the caller sees them: owners named, the caller's access added. */
const boxViews = async <T extends Box>(boxes: readonly T[], context: HubRpcContext) => {
  const views = await withOwnerViews(boxes, context, { access: true });
  const backend = backendOrNull();
  const mismatchesOf = globalThis.__AGENTBOX_HUB_LOGIN_MISMATCHES;
  const marked = views.map((v) => {
    const mismatch = mismatchesOf?.(v.id) ?? [];
    return mismatch.length > 0 ? { ...v, loginMismatch: mismatch } : v;
  });
  // Nobody attaches while a reassign is moving the box, or after one that did
  // not finish (operator keys excepted, as `can()` says).
  return withReassignState(marked, context, backend);
};

/**
 * Refuse a caller who may not attach to box `id`: someone else owns it
 * (`not_box_owner`, naming the owner and the way to take it), or a reassign is
 * moving it.
 */
async function assertMayAttach(
  context: HubRpcContext,
  backend: HubBackend,
  id: string,
): Promise<void> {
  if (backend.boxReassigning(id)) {
    throw apiError('reassigning', `box ${id} is being reassigned; try again in a moment`);
  }
  const box = (await stateFor(context)).boxes.find((b) => b.id === id);
  if (!box) throw apiError('not_found', `box ${id} not found`);
  const half = await backend.assignIncomplete(id);
  if (half && !can(context, 'box.attach', { assignIncomplete: true })) {
    const ref = box.name ?? id;
    const to = (await userNames([half.to]).catch(() => new Map<string, string>())).get(half.to);
    // Finishing it needs its target to still be a member; taking it (or giving
    // it to anyone else) runs the whole reassign again, which also works.
    const again =
      context.userId === half.to
        ? `agentbox assign ${ref}\``
        : `agentbox assign ${ref} --to ${half.to}\` to finish it, or \`agentbox assign ${ref}\` to take it`;
    // `reassigning`, not a new code: an older CLI stops on it too.
    throw apiError(
      'reassigning',
      `box ${ref}'s reassign to ${to ?? half.to} did not finish (${half.step ? `${half.step}: ` : ''}${half.error}), so it may still run on the previous owner's subscriptions and nobody attaches to it. Fix the cause, then run \`${again}.`,
    );
  }
  if (can(context, 'box.attach', { ownerUserId: box.ownerUserId })) return;
  const [view] = await withOwnerViews([box], context);
  const owner = view?.owner ?? { id: box.ownerUserId!, name: box.ownerUserId! };
  const ref = box.name ?? id;
  throw apiError(
    'not_box_owner',
    `box ${ref} is assigned to ${owner.name}; run \`agentbox assign ${ref}\` to take it`,
    { owner },
  );
}

/** A reassign job with its people named. */
async function assignJobOut(job: AssignJobView) {
  const ids = [job.to, job.from, job.by].filter((x): x is string => Boolean(x));
  const names = await userNames(ids).catch(() => new Map<string, string>());
  const ref = (id: string) => ({ id, name: names.get(id) ?? id });
  return {
    jobId: job.jobId,
    boxId: job.boxId,
    status: job.status,
    ...(job.from ? { from: ref(job.from) } : {}),
    to: ref(job.to),
    ...(job.by ? { by: ref(job.by) } : {}),
    startedAt: job.startedAt,
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(job.incomplete !== undefined ? { incomplete: job.incomplete } : {}),
    steps: job.steps.map((s) => ({ ...s })),
  };
}

export const boxesRouter = hub.boxes.router({
  list: read.boxes.list.handler(async ({ context, input }) => {
    // `?ref=<id|name|index>` answers the match SET, so an ambiguous prefix is
    // expressed rather than narrowed. It matches identity, not runtime state.
    const ref = queryParam(input?.query, 'ref');
    if (ref !== undefined) {
      const { boxes } = await stateFor(context);
      const visible = redactBoxesForRole(boxes, context.role);
      return {
        boxes: await boxViews(
          resolveBoxRefView(visible, ref, queryParam(input?.query, 'project')),
          context,
        ),
      };
    }
    // `?live=1`: an SDK probe per cloud box instead of the persisted state.
    const { boxes } = await stateFor(context, { live: queryParam(input?.query, 'live') === '1' });
    return { boxes: await boxViews(redactBoxesForRole(boxes, context.role), context) };
  }),

  create: creator.boxes.create.handler(async ({ context, input }) => {
    const backend = requireBackend();
    const body = bodyOf(context, input?.body);
    // What the registry knows (plugin agents included): GET /agents offers them.
    const sys = globalThis.__AGENTBOX_HUB_SYSTEM;
    const value = valueOf(
      parseCreateBox(body, sys ? [...sys.agents().map((a) => a.id), 'none'] : AGENTS),
    );
    // The PC a box is built for is the caller: with a device token that is the
    // verified device, whatever the body says.
    const device = (context.headers.get(DEVICE_ID_HEADER) ?? '').trim();
    // `opts.localRepos` names folders and clone URLs on THIS machine, which the
    // worker seeds into the box: only a client on this machine (the PC's own
    // CLI) may send them, never one reaching the hub over the network.
    // Two lists of a box's repos: the hub's (`repos`, cloned) and the PC's.
    if (value.opts?.localRepos && value.repos) {
      throw apiError('invalid_request', 'send repos or opts.localRepos, not both');
    }
    if (value.opts?.localRepos && context.headers.get(PEER_LOOPBACK_HEADER) !== '1') {
      throw apiError(
        'invalid_request',
        'opts.localRepos is only accepted from this machine: create a box with several repos from the PC that holds them',
      );
    }
    const req =
      device && value.requester
        ? { ...value, requester: { ...value.requester, machineId: device } }
        : value.requester && !mayNameMachine(context, value.requester.machineId)
          ? { ...value, requester: undefined }
          : value;
    // A box a manager asks for is its owner's unless the body names another.
    const managerOwner = value.managerId
      ? (await backend.getManager(value.managerId).catch(() => null))?.ownerUserId
      : undefined;
    const stamp = await resolveCreateOwner({
      caller: ownerCaller(context),
      ...(value.ownerUserId ? { requested: value.ownerUserId } : {}),
      ...(value.ownerEmail ? { requestedEmail: value.ownerEmail } : {}),
      ...(managerOwner ? { inherited: managerOwner } : {}),
    });
    const tasks = input?.body?.tasks;
    const owner = tasks ? { ...stamp, ...(await stampForTasks(backend, tasks, stamp)) } : stamp;
    const res = await backend.create(req, await metaOf(context, backend), context.tenant, owner);
    if (!res.ok) throw refusal(res.error);
    return { jobId: res.jobId };
  }),

  get: read.boxes.get.handler(async ({ context, input }) => {
    const { id } = input.params;
    const { boxes } = await stateFor(context);
    const box = boxes.find((b) => b.id === id);
    if (!box) throw apiError('not_found', `box not found: ${id}`);
    const [view] = await boxViews([redactBoxForRole(box, context.role)], context);
    return view!;
  }),

  action: write.boxes.action.handler(async ({ context, input }) => {
    const { id } = input.params;
    const action: string = input.params.action;
    if (!isLifecycleAction(action)) {
      throw apiError('invalid_request', `unknown action: ${action}`, {
        allowed: [...LIFECYCLE_ACTIONS],
      });
    }
    // `destroy` dismisses a failed create, so it takes a `job:` id.
    if (action !== 'destroy') refuseJobRow(id, `${action} is not available yet`);
    const backend = await backendForBox(context, id);
    const meta = await metaOf(context, backend);
    if (action === 'destroy') {
      const body = bodyOf(context, (input as { body?: unknown }).body);
      const keepSnapshot = (body as { keepSnapshot?: unknown } | null)?.keepSnapshot === true;
      const res = await backend.destroy(id, { keepSnapshot }, meta);
      if (!res.ok) throw refusal(res.error);
      return { ok: true as const };
    }
    const res = await backend[action](id, meta);
    if (!res.ok) throw refusal(res.error);
    return { ok: true as const };
  }),

  git: {
    status: read.boxes.git.status.handler(async ({ context, input }) => {
      const repo = queryParam((input as { query?: object }).query, 'repo');
      const backend = await backendForBox(context, input.params.id);
      // `repo` only when asked: the single-repo call stays the one-argument call.
      const info =
        repo !== undefined
          ? await backend.getGit(input.params.id, repo)
          : await backend.getGit(input.params.id);
      if (!info.ok) throw apiError('not_found', info.error ?? 'could not read git status');
      return info;
    }),

    run: write.boxes.git.run.handler(async ({ context, input }) => {
      const { id } = input.params;
      const op: string = input.params.op;
      if (!isGitOp(op)) {
        throw apiError('invalid_request', `unknown git op: ${op}`, { allowed: [...GIT_OPS] });
      }
      refuseJobRow(id, 'git ops are not available yet');
      const backend = await backendForBox(context, id);
      const meta = await metaOf(context, backend);
      const body = bodyOf(context, input.body);
      let res: BoxOpResult;
      switch (op) {
        case 'checkout': {
          const v = valueOf(parseGitCheckout(body));
          res =
            v.repo !== undefined
              ? await backend.gitCheckout(id, v.branch, v.args, meta, v.repo)
              : await backend.gitCheckout(id, v.branch, v.args, meta);
          break;
        }
        case 'branch':
          res = await backend.gitNewBranch(id, valueOf(parseGitBranch(body)), meta);
          break;
        case 'pull':
          res = await backend.gitPull(id, valueOf(parseGitPull(body)));
          break;
        case 'push':
          res = await backend.gitPush(id, valueOf(parseGitPush(body)), meta);
          break;
        case 'push-host':
          res = await backend.gitPushHost(id, valueOf(parseGitPushHost(body)), meta);
          break;
      }
      if (!res.ok) {
        // A repo the box does not have, or a several-repo box asked to check out
        // without naming one: the caller's mistake, not a conflict.
        if (res.invalid) {
          throw apiError('invalid_request', res.error, { exitCode: res.exitCode ?? 64 });
        }
        // The box command's own exit code (64 for `push-host` with no host
        // checkout), which the code-to-exit table cannot express.
        throw refusal(
          res.error,
          res.exitCode !== undefined ? { exitCode: res.exitCode } : undefined,
        );
      }
      return { ok: true as const, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
    }),
  },

  branches: read.boxes.branches.handler(async ({ context, input }) => {
    const { id } = input.params;
    const backend = await backendForBox(context, id);
    const { boxes } = await stateFor(context);
    const box = boxes.find((b) => b.id === id);
    if (!box) throw apiError('not_found', `unknown box ${id}`);
    const repo = queryParam((input as { query?: object }).query, 'repo');
    const res =
      repo !== undefined
        ? await backend.listRepoBranches(id, repo)
        : await backend.listBranches(box.projectId, context.tenant);
    if (!res.ok) throw apiError('invalid_request', res.error);
    return { current: res.current, branches: res.branches };
  }),

  services: {
    list: read.boxes.services.list.handler(async ({ context, input }) => {
      const { id } = input.params;
      const backend = requireBackend();
      // An unknown box answers 200 here, so another organization's does too.
      if (!(await backend.boxInOrganization(id, context.tenant))) {
        const none = { services: [], tasks: [], ports: [] };
        return { source: 'unavailable' as const, ...none, error: `box ${id} not found` };
      }
      return backend.getServices(id);
    }),

    restart: write.boxes.services.restart.handler(async ({ context, input }) => {
      const { id } = input.params;
      refuseJobRow(id, 'services are not available yet');
      const backend = await backendForBox(context, id);
      const { name } = valueOf(parseServiceRestart(bodyOf(context, input.body)));
      const res = await backend.restartService(id, name);
      if (!res.ok) throw refusal(res.error);
      return { ok: true as const };
    }),
  },

  vnc: write.boxes.vnc.handler(async ({ context, input }) => {
    const { id } = input.params;
    refuseJobRow(id, 'its desktop is not available yet');
    const backend = await backendForBox(context, id);
    const ttl = parseVncTtl(queryParam(input?.query, 'ttl') ?? null);
    if (!ttl.ok) throw apiError('invalid_request', ttl.message);
    const res = await backend.vncUrl(id, {
      ...(ttl.ttl === undefined ? {} : { ttl: ttl.ttl }),
      loopback: queryParam(input?.query, 'loopback') === '1',
    });
    if (!res.ok) throw refusal(res.error);
    neverCache(context);
    return { url: res.url, ...(res.ttl === undefined ? {} : { ttl: res.ttl }) };
  }),

  display: write.boxes.display.handler(async ({ context, input }) => {
    const { id } = input.params;
    refuseJobRow(id, 'it has no window yet');
    const body = bodyOf(context, input.body) as { action?: unknown } | null;
    const action = body?.action;
    if (action !== 'show' && action !== 'hide') {
      throw apiError('invalid_request', "expected {action: 'show' | 'hide'}");
    }
    const res = await (await backendForBox(context, id)).display(id, action);
    if (!res.ok) throw refusal(res.error);
    return {
      windowOpen: res.windowOpen,
      ...(res.opened === undefined ? {} : { opened: res.opened }),
    };
  }),

  web: read.boxes.web.handler(async ({ context, input }) => {
    const { id } = input.params;
    refuseJobRow(id, 'it has no URL yet');
    const res = await (await backendForBox(context, id)).webUrl(id);
    if (!res.ok) throw refusal(res.error);
    neverCache(context);
    // The sign-in URL carries the gateway token: every member works on every
    // box (lib/authz.ts), so it reaches them too.
    const signIn = isRoleHigherOrEqual(context.role, 'member');
    return {
      url: res.url,
      signInUrl: signIn ? res.signInUrl : null,
      signInPending: signIn ? res.signInPending : false,
    };
  }),

  rename: write.boxes.rename.handler(async ({ context, input }) => {
    const { id } = input.params;
    refuseJobRow(id, 'rename is not available yet');
    const { displayName } = valueOf(parseRenameBox(bodyOf(context, input.body)));
    const res = await (await backendForBox(context, id)).rename(id, displayName);
    if (!res.ok) throw refusal(res.error);
    return { ok: true as const };
  }),

  loginRefused: write.boxes.loginRefused.handler(async ({ context, input }) => {
    const { id } = input.params;
    const body = input.body as { agent?: unknown } | null | undefined;
    if (typeof body?.agent !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(body.agent)) {
      throw apiError('invalid_request', 'body must be {"agent": "<agent id>"}');
    }
    const { boxes } = await stateFor(context);
    const box = boxes.find((b) => b.id === id);
    if (!box) throw apiError('not_found', `box not found: ${id}`);
    return { recorded: await recordLoginRefused(box, body.agent) };
  }),

  account: memberProcedure.boxes.account.handler(async ({ context, input }) => {
    const { id } = input.params;
    const backend = await backendForBox(context, id);
    const body = input.body as { account?: unknown; agent?: unknown } | null | undefined;
    if (typeof body?.account !== 'string' || body.account.length === 0) {
      throw apiError(
        'invalid_request',
        'body must be {"account": "<account id>", "agent"?: "<agent>"}',
      );
    }
    if (body.agent !== undefined && typeof body.agent !== 'string') {
      throw apiError('invalid_request', '"agent" must be a string');
    }
    const res = await backend.switchBoxAccount(id, {
      account: body.account,
      ...(body.agent ? { agent: body.agent } : {}),
    });
    switch (res.kind) {
      case 'not_found':
        throw apiError('not_found', `box not found: ${id}`);
      case 'invalid':
        throw apiError('invalid_request', res.error);
      case 'refused':
        throw apiError('conflict', res.error);
      case 'error':
        throw apiError('internal', res.error);
      default:
        return {
          boxId: res.boxId,
          agent: res.agent,
          from: res.from,
          to: res.to,
          how: res.how,
          restarted: res.restarted,
        };
    }
  }),

  // A destroyed box's buckets stay readable until retention drops them.
  perf: read.boxes.perf.handler(async ({ context, input }) => {
    const { id } = input.params;
    const perf = globalThis.__AGENTBOX_HUB_PERF;
    if (!perf) throw apiError('backend_unavailable', 'the perf store is not enabled on this hub');
    const { sinceMs, untilMs } = perfWindow(
      { since: queryParam(input?.query, 'since'), until: queryParam(input?.query, 'until') },
      3_600_000,
      perf.retentionDays,
    );
    const minTokens = minTokensParam(queryParam(input?.query, 'minTokens'), DEFAULT_MIN_TOKENS);
    const known = async () => (await stateFor(context)).boxes.some((b) => b.id === id);
    let report: object | null;
    try {
      const own = perf.read(id, sinceMs, untilMs, context.tenant);
      const turns = globalThis.__AGENTBOX_HUB_PERF_TURNS;
      const agent = turns
        ? turns.boxThroughput(id, sinceMs, untilMs, minTokens, context.tenant)
        : null;
      const quiet = own.buckets.length === 0 && own.scores.length === 0 && !agent?.turns.length;
      if (quiet && !(await known())) report = null;
      else if (turns && agent) {
        report = {
          ...own,
          buckets: turns.withShares(id, own.buckets, context.tenant),
          minTokens,
          ...agent,
        };
      } else report = own;
    } catch (e) {
      throw storeError(e, 'the perf store');
    }
    if (!report) throw apiError('not_found', `box not found: ${id}`);
    return report as BoxPerf;
  }),

  agent: {
    get: read.boxes.agent.get.handler(async ({ context, input }) => {
      const res = await (
        await backendForBox(context, input.params.id)
      ).getAgentState(input.params.id);
      if (!res) throw apiError('not_found', `box not found: ${input.params.id}`);
      return res as AgentState;
    }),

    add: write.boxes.agent.add.handler(async ({ context, input }) => {
      const { id } = input.params;
      const backend = await backendForBox(context, id);
      const agent = (input.body as { agent?: unknown } | null | undefined)?.agent;
      if (typeof agent !== 'string' || agent.length === 0) {
        throw apiError('invalid_request', 'body must be {"agent": "<agent id>"}');
      }
      const res = await backend.addBoxAgent(id, agent);
      if (res.kind === 'not_found') throw apiError('not_found', `box not found: ${id}`);
      if (res.kind === 'invalid') throw apiError('invalid_request', res.error);
      return { boxId: res.boxId, agents: res.agents };
    }),
  },

  checkpoint: write.boxes.checkpoint.handler(async ({ context, input }) => {
    const { id } = input.params;
    refuseJobRow(id, 'checkpoint is not available yet', false);
    const backend = await backendForBox(context, id);
    const opts = valueOf(parseCheckpointCreate(bodyOf(context, input.body)));
    // Taking a checkpoint is box work; making it the project's default (or
    // overwriting one) is project config, which stays with admins.
    if ((opts.setDefault || opts.replace) && !isRoleHigherOrEqual(context.role, 'admin')) {
      throw apiError(
        'forbidden',
        'setDefault and replace change the project default: this needs the Admin role',
      );
    }
    const res = await backend.createCheckpoint(id, opts, await metaOf(context, backend));
    if (!res.ok) throw refusal(res.error);
    return res;
  }),

  backup: write.boxes.backup.handler(async ({ context, input }) => {
    const { id } = input.params;
    refuseJobRow(id, 'backup is not available yet', false);
    const backend = await backendForBox(context, id);
    const res = await backend.backupBox(id, valueOf(parseBoxBackup(bodyOf(context, input.body))));
    if (!res.ok) throw refusal(res.error);
    return res;
  }),

  upload: write.boxes.upload.handler(async ({ context, input }) => {
    const { id } = input.params;
    refuseJobRow(id, 'sync is not available yet', false);
    const backend = await backendForBox(context, id);
    const body = bodyOf(context, input.body) as { all?: unknown } | null;
    const res = await backend.uploadBox(id, { all: body?.all === true });
    if (!res.ok) throw refusal(res.error);
    return { mode: res.mode, copied: res.copied, conflicts: res.conflicts };
  }),

  clone: creator.boxes.clone.handler(async ({ context, input }) => {
    const { id } = input.params;
    refuseJobRow(id, 'clone is not available yet', false);
    const backend = await backendForBox(context, id);
    const value = valueOf(parseCloneBox(bodyOf(context, input.body)));
    const prepared = await backend.prepareClone(id, value);
    if (!prepared.ok) throw refusal(prepared.error);
    // A clone stays its source's: it runs in the same person's context.
    const source = (await stateFor(context)).boxes.find((b) => b.id === prepared.sourceBoxId);
    const created = await backend.create(
      cloneCreateInput(prepared, value.gitIdentity),
      undefined,
      context.tenant,
      await resolveCreateOwner({
        caller: ownerCaller(context),
        ...(source?.ownerUserId ? { inherited: source.ownerUserId } : {}),
      }),
    );
    if (!created.ok) throw refusal(created.error);
    // The source's box-scope skill bindings follow the clone once its id exists.
    // Not awaited: the caller streams the create job meanwhile.
    const custody = globalThis.__AGENTBOX_HUB_CUSTODY;
    if (custody) {
      void copyBoxBindingsWhenCreated({
        store: custody,
        fromBoxId: prepared.sourceBoxId,
        getJob: (jobId) => backend.getJob(jobId, context.tenant),
        jobId: created.jobId,
        log: (line) => console.warn(`[hub] ${line}`),
      });
    }
    return {
      jobId: created.jobId,
      name: prepared.name,
      workspace: prepared.workspace,
      provider: prepared.provider,
      files: prepared.files,
      ...(prepared.agent ? { agent: prepared.agent } : {}),
      ...(prepared.persistent !== undefined ? { persistent: prepared.persistent } : {}),
    };
  }),

  open: write.boxes.open.handler(async ({ context, input }) => {
    const { id } = input.params;
    refuseJobRow(id, 'open-in is not available yet');
    const backend = await backendForBox(context, id);
    const { app } = valueOf(parseOpenIn(bodyOf(context, input.body)));
    // Opening a terminal or an editor on the box is attaching to it.
    await assertMayAttach(context, backend, id);
    const res = await backend.openIn(id, app);
    if (!res.ok) throw refusal(res.error);
    return { ok: true as const };
  }),

  assign: write.boxes.assign.handler(async ({ context, input }) => {
    const { id } = input.params;
    refuseJobRow(id, 'assign is not available yet', false);
    const backend = await backendForBox(context, id);
    const body = bodyOf(context, (input as { body?: unknown }).body) as { userId?: unknown } | null;
    const userId = body?.userId;
    if (userId !== undefined && (typeof userId !== 'string' || userId.trim().length === 0)) {
      throw apiError('invalid_request', 'userId must be a user id');
    }
    const res = await backend.assignBox(
      id,
      typeof userId === 'string' ? { userId: userId.trim() } : {},
      { userId: context.userId, tenant: context.tenant },
    );
    if (!res.ok) throw apiError(res.code, res.error);
    return assignJobOut(res.job);
  }),

  assignStatus: read.boxes.assignStatus.handler(async ({ context, input }) => {
    const { id } = input.params;
    const backend = await backendForBox(context, id);
    const job = backend.assignStatus(id);
    if (!job) throw apiError('not_found', `box ${id} has not been reassigned`);
    return assignJobOut(job);
  }),

  attach: write.boxes.attach.handler(async ({ context, input }) => {
    const { id } = input.params;
    refuseJobRow(id, 'attach is not available yet');
    const backend = await backendForBox(context, id);
    await assertMayAttach(context, backend, id);
    // A box marked to lose a removed person's login: the attach would start
    // its agent on it, so the hub starts the box itself, which clears it. An
    // agent that imported such a login is refused until the box is reassigned.
    {
      const r = await backend.clearLoginsBeforeAttach(id);
      if (!r.ok) {
        throw apiError('conflict', r.error ?? `box ${id} cannot be attached to right now`);
      }
    }
    return { ok: true as const };
  }),

  instructions: {
    apply: write.boxes.instructions.apply.handler(async ({ context, input }) => {
      const { id } = input.params;
      refuseJobRow(id, 'its instructions cannot be written yet');
      const backend = await backendForBox(context, id);
      const r = await backend.applyBoxInstructions(id);
      if (!r.ok) throw apiError(r.code, r.error);
      return {
        boxId: r.boxId,
        status: r.status,
        ...(r.detail ? { detail: r.detail } : {}),
      };
    }),
  },

  skills: {
    status: read.boxes.skills.status.handler(async ({ context, input }) => {
      const store = globalThis.__AGENTBOX_HUB_CUSTODY;
      if (!store) throw apiError('backend_unavailable', CUSTODY_UNAVAILABLE);
      const backend = backendOrNull() ? await backendForBox(context, input.params.id) : null;
      try {
        const own = await boxSkillsStatus(store, input.params.id);
        // Never served by this hub: the box may pull from the control box.
        const theirs = own.recordedAt ? null : await backend?.controlBoxSkills(input.params.id);
        return { ...(theirs ?? own) };
      } catch (err) {
        throw skillsError(err, 'box skills read failed');
      }
    }),

    sync: adminProcedure.boxes.skills.sync.handler(async ({ context, input }) => {
      const backend = await backendForBox(context, input.params.id);
      const [outcome] = await backend
        .syncSkillBoxes({ boxIds: [input.params.id] })
        .catch((err: unknown) => {
          throw skillsError(err, 'box skills sync failed');
        });
      if (!outcome) throw apiError('internal', 'Value is not JSON serializable');
      return { ...outcome };
    }),
  },

  // The box's library MCP servers (docs/mcp-servers-plan.md, Phase 5). The
  // backend resolves the box's set with the relay's resolver; these only check
  // the box is the caller's organization's.
  mcp: {
    status: read.boxes.mcp.status.handler(async ({ context, input }) => {
      const { id } = input.params;
      refuseJobRow(id, 'it has no MCP servers yet');
      const backend = await backendForBox(context, id);
      try {
        return await backend.boxMcpStatus(id);
      } catch (err) {
        throw apiError(
          'internal',
          `box MCP read failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),

    // A member may: it applies only what the bindings already decide, as
    // `agentbox-ctl mcp sync` in the box's own shell does.
    sync: write.boxes.mcp.sync.handler(async ({ context, input }) => {
      const { id } = input.params;
      refuseJobRow(id, 'it cannot sync yet');
      const backend = await backendForBox(context, id);
      return backend.syncMcpBox(id);
    }),
  },
});

function skillsError(err: unknown, fallback: string) {
  const { code, message, details } = skillsErrorParts(err, fallback);
  return apiError(code, message, details);
}

export const jobsRouter = hub.jobs.router({
  list: read.jobs.list.handler(async ({ context }) => ({
    jobs: (await withOwnerViews(
      await requireBackend().listJobs(context.tenant),
      context,
    )) as JobListRow[],
  })),

  get: read.jobs.get.handler(async ({ context, input }) => {
    const { id } = input.params;
    const found = await requireBackend().getJob(id, context.tenant);
    if (!found) throw apiError('not_found', `job not found: ${id}`);
    const [job] = await withOwnerViews([found], context);
    return {
      id,
      status: job.status,
      ...(job.boxId ? { boxId: job.boxId } : {}),
      ...(job.login ? { login: loginForRole(job.login, context.role) } : {}),
      ...(job.error ? { error: job.error } : {}),
      ...(job.warnings?.length ? { warnings: job.warnings } : {}),
      ...(job.provider ? { provider: job.provider } : {}),
      ...(job.name ? { name: job.name } : {}),
      ...(job.agent ? { agent: job.agent } : {}),
      ...(job.createdAt ? { createdAt: job.createdAt } : {}),
      ...(job.startedAt ? { startedAt: job.startedAt } : {}),
      ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
      ...(job.steps ? { steps: job.steps } : {}),
      ...(job.errorCategory ? { errorCategory: job.errorCategory } : {}),
      ...(job.owner ? { owner: job.owner } : {}),
      ...(job.createdBy ? { createdBy: job.createdBy } : {}),
      ...(job.triggeredBy ? { triggeredBy: job.triggeredBy } : {}),
    } as JobRow;
  }),

  cancel: adminProcedure.jobs.cancel.handler(async ({ context, input }) => {
    const { id } = input.params;
    const backend = requireBackend();
    const res = await backend.cancelJob(id, context.tenant);
    if (!res) throw apiError('not_found', `job not found: ${id}`);
    if (!res.ok) throw apiError(res.code, res.error);
    // The create had registered its box before the cancel landed: that box is
    // destroyed as any box is, so nothing of the cancelled create is left.
    let boxDestroyed: boolean | undefined;
    if (res.boxId && res.status === 'cancelled') {
      const d = await backend.destroy(res.boxId).catch(() => null);
      boxDestroyed = d?.ok === true;
    }
    return {
      id,
      status: res.status,
      ...(res.boxId ? { boxId: res.boxId } : {}),
      ...(boxDestroyed !== undefined ? { boxDestroyed } : {}),
    };
  }),

  loginCode: adminProcedure.jobs.loginCode.handler(async ({ context, input }) => {
    const { id } = input.params;
    const backend = requireBackend();
    const { code } = valueOf(parseLoginCode(bodyOf(context, input.body)));
    const res = await backend.submitLoginCode(id, code, context.tenant);
    if (!res.ok) throw refusal(res.error);
    return { ok: true as const };
  }),
});
