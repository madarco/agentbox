// Creating a box: a local folder goes to the file queue, a repo to the
// control-plane clone queue. Both answer a job.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import {
  isHubRoutableProvider,
  isProviderKind,
  listProjectsConfigured,
  loadEffectiveConfig,
  parseProviderSpec,
  recordProjectLastUsed,
  removeCarryGrant,
  writeCarryGrant,
} from '@agentbox/config';
import {
  persistentRefusal,
  providerWarning,
  resolveCreatePersistent,
  type LlmProxyRecord,
  type PromptAnswer,
  DEFAULT_TENANT_SCOPE,
  explicitTenant,
  ownerStampOf,
  type BoxOwnerStamp,
  type TenantScope,
} from '@agentbox/core';
import { enqueueQueueJob, type QueueAgentKind, type QueueJobCreateOpts } from '@agentbox/relay';
import { findAgentSpec, readState, resolveLlmProxyRecord, toFileRow } from '@agentbox/sandbox-core';
import { isHubWorkerClone, registrationProjectKey } from '../../(projects)/lib/project-key';
import { isMultiRepoProjectId } from '../../(projects)/lib/multi-repo-id';
import { resolveCreateRepos, sameRepoSet } from '../../(projects)/lib/multi-repo-create';
import { checkProjectConfig, overlayKeys } from '../../(projects)/lib/project-config';
import { createMultiRepoStore, type MultiRepoStore } from '../../(projects)/lib/multi-repo-store';
import type { RepoProjectStore } from '../../(projects)/lib/repo-project-store';
import type { CreateJobRepo } from '@agentbox/relay/control-plane';
import { resolveProjectPath } from '../../(projects)/lib/project-list';
import { resolveCreateAccounts } from '../../(subscriptions)/lib/accounts';
import {
  firstOwnersOwnAccounts,
  resolveOwnerWorkerAccounts,
} from '../../(subscriptions)/lib/account-owners';
import { firstOwnerId } from '../../(iam)/lib/people';
import { boxCreateGitIdentity } from '../../(user)/lib/git-identity';
import { isProviderConfigured } from '../../(system)/lib/provider-list';
import type {
  CreateBoxInput,
  CreateBoxResult,
  CreatePreflightResult,
  HubBackend,
} from '../../../lib/boxes/backend-types';
import { SHA_RE, hostOriginOf, verifyFromBranch } from '../../../lib/host-git';
import { isRuntimeProviderName } from '../../../lib/provider-importers';
import { resolveRemoteHub } from '../../../lib/remote-hub';
import type { BoxBackendDeps } from './box-access';
import { sameOrganization } from './box-scope';
import { localFolderOf, registrationOfRecord } from './box-view';
import { controlPlaneCreateRequest } from './control-plane-create';
import { answerMapAsker, collectAsker } from './create-askers';
import { runCreateGates } from './create-gates';

export function createBoxCreateBackend({
  handle,
  multiRepoStore,
  repoProjects,
}: Pick<BoxBackendDeps, 'handle'> & {
  multiRepoStore?: MultiRepoStore;
  /** Repos registered by URL (`hub project push`): a project id with nothing else behind it. */
  repoProjects?: Pick<RepoProjectStore, 'get'>;
}): Pick<HubBackend, 'create' | 'createPreflight'> {
  const projects = (): MultiRepoStore => (multiRepoStore ??= createMultiRepoStore());

  /**
   * The repos of a several-repo create (multi-repo plan §4.3): a multi-repo
   * project's, a subset of them, or a one-off list. The project is read under
   * the caller's organization, so another organization's id is "not found",
   * and every URL passes the shape checks a project's list does. Not an owner
   * check: a URL's owner is not matched to the caller's organization (open,
   * as for `repoUrl`; multi-repo plan §9).
   */
  async function severalRepos(
    input: CreateBoxInput,
    scope: TenantScope,
  ): Promise<
    | { ok: true; repos: CreateJobRepo[]; projectId?: string; projectSubset?: true }
    | { ok: false; error: string }
  > {
    const record =
      input.projectId && isMultiRepoProjectId(input.projectId)
        ? await projects().get(input.projectId, scope)
        : undefined;
    if (input.projectId && isMultiRepoProjectId(input.projectId) && !record) {
      return { ok: false, error: `project not found: ${input.projectId}` };
    }
    const r = resolveCreateRepos({
      ...(record ? { record } : {}),
      ...(input.repos ? { repos: input.repos } : {}),
    });
    if (!r.ok) return r;
    // `--use-branch` reuses ONE existing branch; a folder of clones has no
    // single repo it would name.
    if (input.opts?.useBranch) {
      return {
        ok: false,
        error: 'useBranch works on a single-repo box; use base per repo instead',
      };
    }
    // A subset is decided now, against the list the project has now: an edit
    // to it before the job runs must not turn this box into the whole project.
    const subset = Boolean(record && input.repos && !sameRepoSet(record.repos, r.value));
    return {
      ok: true,
      repos: r.value,
      ...(record ? { projectId: record.id } : {}),
      ...(subset ? { projectSubset: true as const } : {}),
    };
  }

  /**
   * The repo a project's boxes are cloned from. A control box's projects ARE
   * repos — it holds no working copy — so the origin comes from a box
   * registration rather than from `git remote` in a folder that isn't there.
   */
  async function projectRepoUrl(projectId: string, scope: TenantScope): Promise<string | null> {
    const path = await resolveProjectPath(projectId, scope);
    if (path && existsSync(path)) {
      const origin = await hostOriginOf(path);
      if (origin) return origin;
    }
    // The folder is gone (or has no origin): fall back to what the registry
    // recorded while it was there, then to a box registration's git identity.
    const entry = (await listProjectsConfigured()).find((e) => e.hash === projectId);
    if (entry?.originUrl) return entry.originUrl;
    const registered = await repoProjects?.get(projectId, scope).catch(() => null);
    if (registered) return registered.originUrl;
    const regs = await handle.store.listBoxes(scope).catch(() => []);
    for (const reg of regs) {
      if (!reg.originUrl) continue;
      if (registrationProjectKey(reg).id === projectId) return reg.originUrl;
    }
    // A box adopted with no checkout and no registration has its repo on its record.
    for (const b of (await readState()).boxes) {
      if (!b.originUrl || localFolderOf(b) || !sameOrganization(b.tenant, scope)) continue;
      if (registrationProjectKey(registrationOfRecord(b)).id === projectId) return b.originUrl;
    }
    return null;
  }

  /**
   * Enqueue a create on the control-plane queue — the path that leases a push
   * token, clones the repo and overlays the custody seed. Used when there is no
   * host checkout to build from, which on a control box is always.
   *
   * Returns the create-job id; `getJob` resolves it from the Store and the worker
   * writes `~/.agentbox/logs/queue-<id>.log`, so the UI follows it exactly like a
   * local queue job.
   */
  async function createViaControlPlane(
    input: CreateBoxInput,
    scope: TenantScope,
    owner: BoxOwnerStamp,
  ): Promise<CreateBoxResult> {
    if (process.env.AGENTBOX_HUB_WORKER !== 'on' || !handle.store.enqueueCreateJob) {
      const what = input.repoUrl ?? `project ${input.projectId ?? '(none)'}`;
      return {
        ok: false,
        error: `${what} has no folder on this machine, and this hub has no create worker to clone it with`,
      };
    }
    const several =
      input.repos || (input.projectId && isMultiRepoProjectId(input.projectId))
        ? await severalRepos(input, scope)
        : undefined;
    if (several && !several.ok) return { ok: false, error: several.error };
    const primary = several?.repos.find((r) => r.primary) ?? several?.repos[0];
    // The CLI sends `repoUrl` directly (it holds the origin); the web UI sends a
    // projectId whose repo the hub resolves. Prefer the explicit repoUrl. A
    // several-repo job names its primary here, for readers of one repo.
    const repoUrl =
      primary?.url ??
      input.repoUrl ??
      (input.projectId ? await projectRepoUrl(input.projectId, scope) : null);
    if (!repoUrl) {
      return {
        ok: false,
        error: `project ${input.projectId ?? '(none)'} has no repo URL — a hub create clones from the origin, so the project must have one`,
      };
    }
    const mapped = controlPlaneCreateRequest(input, repoUrl);
    if (!mapped.ok) return { ok: false, error: mapped.error };
    if (input.config !== undefined) {
      const check = checkProjectConfig(input.config, overlayKeys());
      if (!check.ok) return { ok: false, error: check.error };
    }
    if (several?.ok) {
      mapped.request.repos = several.repos;
      if (input.config !== undefined) mapped.request.config = input.config;
      if (several.projectId) mapped.request.projectId = several.projectId;
      if (several.projectSubset) mapped.request.projectSubset = true;
    }
    // The hub egress proxy: the client sends a mode, the upstream is THIS
    // hub's address (llm-accounts Phase 7). No project config here: the mode
    // falls back to this hub's own global `llm.proxy`.
    try {
      const llmProxy = resolveLlmProxyRecord(
        mapped.request.provider ?? 'docker',
        (await loadEffectiveConfig(os.homedir())).effective.llm,
        input.opts?.llmProxy,
      );
      if (llmProxy) mapped.request.opts = { ...mapped.request.opts, llmProxy };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (mapped.dropped.length > 0) {
      // Says so out loud rather than building a box that quietly is not what was
      // asked for. Reaches a CLI as a job-log warning; a client that shows no
      // logs still has it in the hub's own.
      console.warn(
        `[hub] ` +
          providerWarning(
            `this hub does not understand ${mapped.dropped.join(', ')} — the box is being built without ${mapped.dropped.length === 1 ? 'it' : 'them'} (upgrade the control box)`,
          ),
      );
    }
    const id = randomUUID();
    await handle.store.enqueueCreateJob(
      {
        id,
        status: 'queued',
        request: mapped.request,
        createdAt: new Date().toISOString(),
        ...ownerStampOf(owner),
      },
      scope,
    );
    return { ok: true, jobId: id };
  }

  /** `input.repos` leaves out some of its multi-repo project's repos (or is not the project's). */
  async function pickedSubset(input: CreateBoxInput, scope: TenantScope): Promise<boolean> {
    const record = await projects().get(input.projectId!, scope);
    if (!record) return true;
    const r = resolveCreateRepos({ record, repos: input.repos! });
    return !r.ok || !sameRepoSet(record.repos, r.value);
  }

  return {
    async create(input, _meta, scope = DEFAULT_TENANT_SCOPE, owner = {}): Promise<CreateBoxResult> {
      try {
        // The canonical fork (same route, behavior differs inside): a `repoUrl`
        // (or a projectId with no local folder — a control box's projects are
        // repos, not folders) goes to the control-plane clone queue, the one path
        // that leases a token, clones the repo and applies the custody seed. A
        // resolvable local workspace goes to the file queue. Same 202 {jobId}.
        // Resolve the project by id server-side — never trust a client path.
        const workspace = input.projectId ? await resolveProjectPath(input.projectId, scope) : null;
        const noAgent = input.agent === 'none';
        // A SERVICE agent's box hosts a daemon: an autopause or an idle lapse is
        // an outage, so it defaults to always-on. Derived from the registry row's
        // `caps.surface`, never from an agent id, and left `undefined` when there
        // is no opinion so the worker's own `box.persistent` still decides.
        //
        // Derived ABOVE the control-plane fork, not inside the local-queue branch
        // below it: a repo-based create takes that fork first, so deriving it
        // there gave a hub-cloned service box no `persistent: true` at all.
        const persistent = resolveCreatePersistent({
          spec: noAgent ? undefined : findAgentSpec(input.agent),
          flag: input.opts?.persistent,
        });
        // Refuse here rather than let the worker's `provider.create` fail: a
        // service agent on a capped provider must be told no, not handed the
        // expendable box it did not ask for.
        if (persistent) {
          const refusal = persistentRefusal((input.provider ?? 'docker').trim());
          if (refusal) return { ok: false, error: refusal };
        }
        // A box built from the project's folder on this machine takes the
        // folder as it is: there is no subset of it to build. Every repo of
        // the project (a CLI routed to a hub on its own machine, `hub expose`)
        // is not a subset: the worker clones them.
        if (
          input.repos &&
          input.projectId &&
          isMultiRepoProjectId(input.projectId) &&
          workspace &&
          existsSync(workspace) &&
          (await pickedSubset(input, scope))
        ) {
          return {
            ok: false,
            error:
              'this project has a folder on this machine, and a box built from it takes all its repos: create without picking repos',
          };
        }
        // A repos list (or a multi-repo project with no folder here) is cloned
        // by the worker: one clone per repo, then the project's agentbox.yaml.
        if (input.repoUrl || input.repos || !workspace || !existsSync(workspace)) {
          // Carry the derived value on the request: the control-plane mapping
          // only forwards `opts.persistent`, so an unset one would drop it.
          return await createViaControlPlane(
            persistent === undefined ? input : { ...input, opts: { ...input.opts, persistent } },
            scope,
            owner,
          );
        }
        // Provider gate (defense-in-depth: a client could bypass the disabled UI
        // option). Default docker; reject unknown kinds and unconfigured providers.
        const provider = (input.provider ?? 'docker').trim();
        // A host-qualified `docker:<alias>` / `remote-docker:<alias>` spec targets a
        // registered remote-docker host — validate the alias (the worker parses the
        // spec out of providerName). Bare names take the configured-provider gate.
        const spec = parseProviderSpec(provider);
        if (spec.remoteHost) {
          const alias = spec.remoteHost;
          const rd = await import('@agentbox/sandbox-remote-docker');
          if (!rd.getHostAlias(alias)) {
            return {
              ok: false,
              error: `unknown remote-docker host '${alias}' — add it in Settings`,
            };
          }
        } else if (!isProviderKind(provider)) {
          // Provider PLUGIN: registration in ~/.agentbox/plugins.json is the
          // gate. Plugins own their own setup story (a `prepare` step is
          // optional for them), so there is no prepared-state `base` marker to
          // check — `isProviderConfigured` would reject every one of them.
          if (!isRuntimeProviderName(provider))
            return { ok: false, error: `unknown provider ${provider}` };
        } else {
          if (!isProviderConfigured(provider)) {
            // With a control box configured, cloud boxes are ITS job — this UI
            // is a mirror, not a second create path — so say where to go rather
            // than tell the user to set up a provider this host won't use.
            const hub = isHubRoutableProvider(provider) ? await resolveRemoteHub() : null;
            if (hub) {
              return {
                ok: false,
                error: `create ${provider} boxes on the control box (${hub.url}) — this host mirrors its state`,
              };
            }
            return { ok: false, error: `provider ${provider} is not set up on this host` };
          }
        }
        // Remember what this create picked, so the next open of a create picker
        // (web, tray) starts from it. Past the gates above, so a refused create
        // records nothing; at ENQUEUE rather than on the worker's success,
        // because it is a UI default and the provider the user just chose is the
        // right pre-selection even if that build later fails. Update-only, so a
        // control box's per-job clone can never register itself as a project.
        // An agentless create records only the provider: "I once made a bare
        // box" is no evidence about which agent to pre-select.
        if (!isHubWorkerClone(workspace)) {
          void recordProjectLastUsed(workspace, {
            provider,
            ...(noAgent ? {} : { agent: input.agent }),
          }).catch(() => {});
        }
        // For a no-agent box `agent` is inert (the worker ignores it when noAgent);
        // keep a valid placeholder so the closed QueueAgentKind union holds.
        const agent: QueueAgentKind =
          input.agent === 'claude' || input.agent === 'none' ? 'claude-code' : input.agent;
        const name = input.name?.trim() || undefined;
        // Base ref for the box's per-box branch (else HEAD). Validate against the
        // host repo up front so a typo fails here, not mid-build.
        const fromBranch = input.fromBranch?.trim() || undefined;
        if (fromBranch) {
          const v = await verifyFromBranch(workspace, fromBranch);
          if (!v.ok) return { ok: false, error: v.error };
          // Cloud providers seed via `git clone --branch <ref>`, which only accepts
          // branch/tag names — a SHA passes rev-parse but fails at provisioning, so
          // reject it here rather than leave a half-built box.
          if (provider !== 'docker' && SHA_RE.test(fromBranch)) {
            return {
              ok: false,
              error: `base ref "${fromBranch}" is a commit SHA; ${provider} boxes can only branch from a branch or tag name`,
            };
          }
        }
        // Setup wizard: seed the agent's first turn to generate agentbox.yaml.
        // Inert for a no-agent box (nothing to run it).
        const setupWizard = !noAgent && input.setupWizard === true;
        // Enqueue a detached create job (the same pipeline as `agentbox <agent>
        // -i`): the worker runs createBox() — including the full sync layer —
        // then starts the agent in a detached tmux session (unless noAgent, which
        // stops after create, like `agentbox create`). It never attaches. The
        // worker names the box from `createOpts.name` (like the CLI's
        // pickCreateOpts), so the typed name must go there, not only on boxName.
        // Box-shaping knobs the CLI `create` resolved (image, snapshot, limits,
        // carry, size/location, credential-sync, ...). Threaded end-to-end so a
        // hub-routed create builds the SAME box the old inline path did — dropping
        // one is an invisible capability regression. Absent (web-UI create) → the
        // worker's config defaults. `workspace`/`name`/`fromBranch` are authoritative
        // here (resolved server-side), so they win over any opts echo.
        const o = input.opts ?? {};
        // The host-boundary gates (`carry:`, model auth) run HERE, before the job
        // is queued — the same front-loading the CLI's `-i` path does. A client
        // that ran the preflight replays its answers; one that did not gets each
        // prompt's fallback, and a `required` one (carry, which moves host
        // secrets) fails the create loudly instead of silently skipping.
        let gated;
        try {
          gated = await runCreateGates({
            workspace,
            agent: input.agent,
            ask: answerMapAsker(o.promptAnswers as PromptAnswer[] | undefined),
            // Both are the API equivalents of a CLI flag, so they are threaded
            // INTO the gate rather than merged with its answer afterwards —
            // precedence lives in one place, and an explicit empty
            // `borrowCredentials` (a deliberate "none") cannot lose to a
            // fall-through.
            ...(o.carryYes ? { carryYes: true } : {}),
            // A CLI create ran this same gate on the host and posts its answer;
            // a skip has to arrive as a decision, not as an absent one, or the
            // `required` carry prompt is re-asked with nobody there to answer.
            ...(o.carrySkip ? { carrySkip: true } : {}),
            // `--carry ask`'s API twin. Accepted on the wire since the preflight
            // shipped but never threaded here, so a GUI client could show the
            // table again and then create a box that silently reused the grant.
            ...(o.carryAsk ? { carryAsk: true } : {}),
            ...(o.borrowCredentials !== undefined
              ? { borrowCredentials: o.borrowCredentials }
              : {}),
          });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        if (gated.cancelled) return { ok: false, error: 'create cancelled' };
        let accounts: Record<string, string> = {};
        try {
          // A box runs on its owner's subscriptions: a person other than the
          // hub's first owner gets their own; the first owner's create keeps
          // today's resolution, minus anyone else's account.
          const seed = {
            ownerUserId: owner.ownerUserId ?? null,
            firstOwner: await firstOwnerId().catch(() => null),
          };
          const lenders = gated.borrowCredentials.filter((id) => !id.startsWith('env:'));
          const owned = await resolveOwnerWorkerAccounts({
            agents: [...(input.agent ? [input.agent] : []), ...lenders],
            names: o.accounts,
            seedOwner: seed,
            startsSession: Boolean(input.prompt) || input.startAgent === true,
            envAuth: gated.borrowCredentials.some((id) => id.startsWith('env:')),
          });
          accounts =
            owned ??
            (await firstOwnersOwnAccounts(
              await resolveCreateAccounts({
                workspace,
                ...(input.agent ? { agent: input.agent } : {}),
                ...(o.accounts ? { accounts: o.accounts } : {}),
                borrowCredentials: gated.borrowCredentials,
              }),
              seed,
            ));
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        let gitIdentity: Awaited<ReturnType<typeof boxCreateGitIdentity>>;
        try {
          gitIdentity = await boxCreateGitIdentity(o.gitIdentity, owner);
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        // The hub egress proxy (llm-accounts Phase 7): the mode is the client's
        // or the project's; port and URL are THIS hub's (global config only).
        let llmProxy: LlmProxyRecord | undefined;
        try {
          llmProxy = resolveLlmProxyRecord(
            provider,
            (await loadEffectiveConfig(os.homedir())).effective.llm,
            o.llmProxy ?? (await loadEffectiveConfig(workspace)).effective.llm.proxy,
          );
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        // Declined after a re-review: withdraw the standing approval, or the
        // next create would silently copy what the user just refused.
        if (gated.carryDeclined && !isHubWorkerClone(workspace)) {
          void removeCarryGrant(workspace).catch(() => {});
        }
        // Record the carry approval as this project's standing grant, so the
        // next create — from any surface — does not re-ask for the same list.
        // Only a fresh human approval: `carryFromGrant` is already stored, and
        // `opts.carryYes` (clone/restore) is a one-shot bypass, not a review.
        // Same clone guard as the last-used memo: a control box's per-job
        // checkout is not a project anyone approves files for.
        if (
          gated.carryGrantId &&
          !gated.carryFromGrant &&
          !o.carryYes &&
          !isHubWorkerClone(workspace)
        ) {
          void writeCarryGrant(workspace, {
            approvedId: gated.carryGrantId,
            approvedAt: new Date().toISOString(),
            files: gated.carry.map((e) => {
              const row = toFileRow(e);
              return {
                src: row.src,
                dest: row.dest,
                kind: row.kind,
                ...(row.mode !== undefined ? { mode: row.mode } : {}),
                ...(row.user !== undefined ? { user: row.user } : {}),
                ...(row.flags.length > 0 ? { flags: row.flags } : {}),
              };
            }),
          }).catch(() => {});
        }
        const { job } = await enqueueQueueJob({
          agent,
          boxName: name ?? '',
          providerName: provider,
          prompt: noAgent ? '' : (input.prompt ?? ''),
          agentArgs: input.agentArgs ?? [],
          ...(noAgent ? { noAgent: true } : {}),
          ...(setupWizard ? { setupWizard: true } : {}),
          ...(input.foreground ? { foreground: true } : {}),
          createOpts: {
            workspace,
            name,
            fromBranch,
            image: o.image,
            snapshot: o.snapshot,
            hostSnapshot: o.hostSnapshot,
            withPlaywright: o.withPlaywright,
            withEnv: o.withEnv,
            envFiles: o.envFiles,
            vnc: o.vnc,
            persistent,
            ...(o.skills ? { skills: o.skills } : {}),
            ...(o.mcp ? { mcp: o.mcp } : {}),
            ...(explicitTenant(scope) ? { tenant: scope } : {}),
            ...ownerStampOf(owner),
            resync: o.resync,
            sharedDockerCache: o.sharedDockerCache,
            portless: o.portless,
            sessionName: o.sessionName,
            dangerouslySkipPermissions: o.dangerouslySkipPermissions,
            remoteControl: o.remoteControl,
            memory: o.memory,
            cpus: o.cpus,
            pidsLimit: o.pidsLimit,
            disk: o.disk,
            build: o.build,
            imageRegistry: o.imageRegistry,
            credentialSync: o.credentialSync,
            bundleDepth: o.bundleDepth,
            useBranch: o.useBranch,
            ...(o.localRepos ? { localRepos: o.localRepos } : {}),
            gitPushMode: o.gitPushMode,
            size: o.size,
            location: o.location,
            // A pin only when the caller says so: a create built by
            // `buildHubCreateOpts` carries it in providerOptions, the CLI's own
            // hub create as a field. A bare `location` (web, clone) may fail over.
            ...(o.locationPinned === true || o.providerOptions?.['locationPinned'] === true
              ? { locationPinned: true }
              : {}),
            inbound: o.inbound,
            remoteHost: o.remoteHost,
            // Resolved server-side by the gates above, so a tray/web create
            // carries the same files and borrows the same login a CLI one does.
            // These win over any client echo: the answer is the client's, the
            // resolution is ours.
            carry: gated.carry as QueueJobCreateOpts['carry'],
            borrowCredentials: gated.borrowCredentials,
            ...(Object.keys(accounts).length > 0 ? { accounts } : {}),
            ...(llmProxy ? { llmProxy } : {}),
            // Same precedence as the worker's clones: the requester's, then the
            // hub default; the folder's own effective git config (repo-local
            // override included) and the fallback come after, in the provider.
            // A web or tray create from a folder here sends none.
            ...(gitIdentity ? { gitIdentity } : {}),
            // Restore only. Not reachable from the wire — `parseCreateBox` does
            // not accept it — so a plain create cannot ask the worker to push an
            // arbitrary directory into a box's agent config dir.
            ...(o.restore ? { restore: o.restore } : {}),
          },
        });
        handle.pokeQueue();
        return { ok: true, jobId: job.id };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async createPreflight(input, tenant): Promise<CreatePreflightResult> {
      const empty: CreatePreflightResult = { prompts: [], unavailable: [] };
      const workspace = input.projectId ? await resolveProjectPath(input.projectId, tenant) : null;
      // A control box's projects are repos, not folders: its worker clones them
      // on the VPS and can read neither the caller's `agentbox.yaml` nor their
      // host logins. Say so — a client that is told carry is unavailable can
      // tell the user, where a silent empty list looks like "nothing to ask".
      if (!workspace || !existsSync(workspace)) {
        return {
          prompts: [],
          unavailable: [
            {
              topic: 'carry',
              reason:
                "This hub runs somewhere else, so it can't reach files on your machine. They won't be copied.",
            },
            {
              topic: 'model-auth',
              reason: "This hub runs somewhere else, so it can't reach your logins.",
            },
          ],
        };
      }
      try {
        const asker = collectAsker();
        const res = await runCreateGates({
          workspace,
          agent: input.agent,
          ask: asker.ask,
          collecting: true,
          ...(input.carryAsk ? { carryAsk: true } : {}),
        });
        return { prompts: asker.collected, unavailable: res.unavailable };
      } catch (err) {
        // A hard resolver error (a missing non-optional src, an over-cap entry)
        // is the same failure `create` would hit. Surface it as an unavailable
        // gate so the form can show it before the user commits to a box.
        return {
          ...empty,
          unavailable: [
            { topic: 'carry', reason: err instanceof Error ? err.message : String(err) },
          ],
        };
      }
    },
  };
}
