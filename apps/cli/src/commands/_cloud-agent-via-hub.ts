/**
 * Cloud-agent routing through the control box.
 *
 * `agentbox claude|codex|opencode` on a cloud provider, with a control box
 * configured (and `cloud.viaHub` on), builds the box ON the control box instead
 * of on this machine — so it lives in the same place as `agentbox create` boxes.
 * The resident hub worker clones the repo VPS-side and provisions the box.
 *
 * Two shapes:
 *   - **Foreground** (`createCloudBoxViaHubAndAdopt`): the worker creates the box
 *     "cold" (no agent), then this PC ADOPTS it (local state + SSH keys) so the
 *     normal attach path launches the agent and drops you into the session.
 *   - **Background `-i`** (`enqueueAgentJobViaHub`): the worker creates the box AND
 *     starts the agent detached with the seed prompt (it seeds the agent login
 *     from custody first), so the whole run lives on the VPS — laptop off from
 *     submit on. No adopt/attach here; it's fire-and-forget.
 */
import { sayJobContinuesOnInterrupt } from '../control-plane/job-interrupt.js';
import type { BoxRecord } from '@agentbox/sandbox-docker';
import type { HubWireCreateOpts } from '../lib/hub-create-opts.js';
import { readGitOriginUrl, type CarrySeedSource } from '@agentbox/sandbox-cloud';
import {
  resolveCustodyTarget,
  resolveHubApiTarget,
  syncAgentCredentialsIfChanged,
} from './control-plane.js';
import { adoptHubBox } from '../control-plane/hub-adopt.js';
import { providerSpecFor } from '../provider/spec.js';
import { HubApiClient, type HubApiCreateBoxInput } from '../control-plane/hub-api-client.js';
import {
  confirmOnTerminal,
  hubRepoBody,
  hubRepoSetOf,
  pushHubRepoSeeds,
  type HubRepoSet,
  watchJobApprovals,
  withPrimaryBase,
} from '../control-plane/hub-repos.js';
import { streamJobToCompletion } from '../control-plane/job-stream.js';
import { hubCreateIdentity, pushCreateSeed } from '../control-plane/create-target.js';
import { CustodyClient } from '../control-plane/custody-client.js';
import { makeProgressReporter } from '@agentbox/cli-kit';
import { UserFacingError, type AgentId } from '@agentbox/core';
import { ReposConfigError } from '@agentbox/ctl';
import { BoxReposError } from '../lib/box-repos.js';
import { registerCurrentSession } from '../lib/host-session.js';
import { readCurrentBranch } from '@agentbox/relay';
import { ownerFields } from '../lib/box-owner-flag.js';

/**
 * Run a hub create under ONE self-updating status line.
 *
 * The job goes enqueued → queued → running, which used to print a line per
 * transition, each repeating the same job uuid — three lines of noise for one
 * thing changing state. A spinner rewrites the single line instead, and the id
 * (which the user can't act on) is gone. The worker's own progress lines land on
 * the same line, so the wait reads like a local create rather than a static
 * `running` for the minutes a cloud create takes.
 *
 * `verbose` swaps the spinner for the streamed-lines reporter the local create
 * path uses under `-v` — a clamped single line hides most of a remote log.
 *
 * Owns the try/catch so the line is always closed: an un-stopped clack spinner
 * leaves the terminal spinning after the command has already failed.
 */
export async function withHubJobLine<T>(
  work: (
    onStatus: (line: string) => void,
    ask: (message: string, signal: AbortSignal) => Promise<boolean | null>,
  ) => Promise<T>,
  finish: (result: T) => string,
  opts: { verbose?: boolean } = {},
): Promise<T> {
  const s = makeProgressReporter(opts.verbose === true);
  let started = false;
  // While a question is open, status lines wait: a restarted spinner would
  // draw over the prompt.
  let asking = false;
  const onStatus = (line: string): void => {
    if (asking) return;
    if (started) {
      s.message(line);
      return;
    }
    started = true;
    s.start(line);
  };
  // A question needs the line stopped first, or the spinner redraws over it;
  // the next status line starts it again.
  const ask = async (message: string, signal: AbortSignal): Promise<boolean | null> => {
    if (!process.stdin.isTTY) return null;
    if (started) {
      s.stop('the remote hub is waiting for an approval');
      started = false;
    }
    asking = true;
    try {
      return await confirmOnTerminal(message, signal);
    } finally {
      asking = false;
    }
  };
  try {
    const result = await work(onStatus, ask);
    if (started) s.stop(finish(result));
    return result;
  } catch (err) {
    if (started) s.stop('the remote hub create failed', 1);
    throw err;
  }
}

export interface CloudAgentViaHubArgs {
  /** Bare provider name (post `parseProviderSpec`). */
  providerName: string;
  /** `--tasks`: the hub checks them against the box owner and records their author. */
  tasks?: { workspaceId: string; ids: string[] };
  /** `--owner <user-id|email>`: the member the box is for (default: the caller). */
  owner?: string;
  /**
   * remote-docker only: the engine alias. The hub is sent `docker:<alias>`, not
   * the bare name — a bare `remote-docker` there would name no engine at all.
   */
  remoteHost?: string;
  /** Absolute project root — its `origin` is what the hub worker clones. */
  projectRoot: string;
  /** Agent this box is for; rides the registration so an adopt relaunches it. */
  agent: AgentId;
  /** Friendly box name (`--name`), or undefined to let the worker pick one. */
  name?: string;
  /** `--from-branch` base ref for the box's per-box branch. */
  fromBranch?: string;
  /**
   * `--persistent` / `--no-persistent`, already resolved (a service agent's
   * default included). Left out of the request when undefined so the control
   * box's own `box.persistent` still decides — sending `false` there would
   * override it.
   */
  persistent?: boolean;
  /** `--url` control-box override (else `relay.controlPlaneUrl`). */
  urlFlag?: string;
  /**
   * Everything box-shaping this machine resolved, from `buildHubCreateOpts`.
   *
   * It MUST travel. The control box has no checkout and no per-project config
   * for this repo — `~/.agentbox/projects/<hash>/config.yaml` lives here — so an
   * option left out is not "use the project's", it is "use the provider's
   * default". A project pinned to `cx33` silently got the default size.
   */
  opts?: HubWireCreateOpts;
  /**
   * Model-auth sources the caller's gate already resolved (`--model-auth`).
   *
   * The SELECTION travels, never the secret. `syncAgentCredentialsIfChanged`
   * below has already put this machine's logins in the control box's custody,
   * and the worker materializes them into the host-backup path `provider.create`
   * reads — so naming the source here is all it takes for the box to get the
   * USER's login rather than whatever the control box itself holds.
   */
  borrowCredentials?: string[];
  /** Named LLM account per agent (`--account`), resolved by the caller. */
  accounts?: Record<string, string>;
  /**
   * Approved `carry:` entries, from the gate the caller already ran. Pushed to
   * custody with the rest of the seed so the hub worker can apply them.
   *
   * Not optional in spirit: the user was shown these paths and said yes, and a
   * hub create that ignores them produces a box quietly missing files a local
   * create would have copied.
   */
  carry?: CarrySeedSource[];
  /** `--repo` flags: from a folder of clones, the repos the hub clones. */
  repoFlags?: readonly string[];
  /** `--carry-yes`: approve the job's repo approval without asking. */
  carryYes?: boolean;
  /** Ask a yes/no question under the caller's status line; null when it cannot. */
  ask?: (message: string, signal: AbortSignal) => Promise<boolean | null>;
  /** Progress lines (enqueue + poll transitions + the hub worker's own log). */
  onStatus?: (line: string) => void;
  /** Full transcript: the hub worker's log lines, then the adopt log. */
  onLog?: (line: string) => void;
}

/**
 * What both hub-create shapes do before the body: the two credentials, this
 * machine's logins and seed in custody, and the repo half of the body (the
 * origin's, or a folder of clones' project, repos and top file). Null when the
 * control box is not fully configured or the folder has nothing to clone.
 */
async function prepareHubCreate(args: CloudAgentViaHubArgs): Promise<{
  client: HubApiClient;
  apiTarget: { url: string; apiKey: string };
  custody: { url: string; adminToken: string };
  repoBody: Partial<HubApiCreateBoxInput>;
  fromBranch?: string;
} | null> {
  const { projectRoot, urlFlag, carry, onLog } = args;
  // Both the `/api/v1` client (createBox) and the admin custody target (seed push
  // + SSH-key pull) must be present — a fully-configured control box has both. If
  // either is missing the box isn't hub-buildable from here, so fall back to local.
  const apiTarget = await resolveHubApiTarget(urlFlag, { quiet: true });
  const custody = await resolveCustodyTarget(urlFlag, { quiet: true });
  if (!apiTarget || !custody) return null;
  const repoUrl = await readGitOriginUrl(projectRoot).catch(() => undefined);
  // A folder of clones has no origin: the hub clones each of its repos.
  let repoSet: HubRepoSet | null = null;
  if (!repoUrl) {
    try {
      repoSet = await hubRepoSetOf(projectRoot, args.repoFlags);
    } catch (err) {
      // A flag the hub route cannot resolve is the user's to fix, not a crash.
      if (err instanceof BoxReposError || err instanceof ReposConfigError) {
        throw new UserFacingError(err.message);
      }
      throw err;
    }
  }
  if (!repoUrl && !repoSet) return null;
  // Refresh custody's agent credentials FIRST. The worker seeds the box from
  // custody, and this machine holds the freshest token — without this the box
  // comes up logged out with whatever was last pushed (a Claude refresh rotates
  // the token, so a stale copy is dead, not merely expired).
  await syncAgentCredentialsIfChanged(urlFlag);
  const client = new HubApiClient(apiTarget);
  // The base the box forks from. Defaulted HERE because the control box holds
  // no checkout: without it the box (and its timeline row) takes the repo's
  // default branch rather than the branch this machine is on. A folder of
  // clones sends each checkout's own branch as its base.
  const explicitBase = args.fromBranch?.trim() || undefined;
  if (repoSet) {
    await pushHubRepoSeeds(custody, repoSet, onLog ?? (() => {}));
    const repoBody = await hubRepoBody(client, withPrimaryBase(repoSet, explicitBase), (w) =>
      args.onStatus?.(`warning: ${w}`),
    );
    return {
      client,
      apiTarget,
      custody,
      repoBody,
      ...(explicitBase ? { fromBranch: explicitBase } : {}),
    };
  }
  // Push the project seed so the clone-side worker overlays .env / untracked files
  // a fresh clone can't provide (best-effort, hash-skipped).
  await pushCreateSeed({
    custody,
    repoUrl: repoUrl!,
    projectRoot,
    ...(carry?.length ? { carry } : {}),
    onLog: onLog ?? (() => {}),
  });
  return {
    client,
    apiTarget,
    custody,
    // `repoUrl` (alias-expanded), the alias form, and the key this machine
    // filed the seed under.
    repoBody: await hubCreateIdentity(repoUrl!, projectRoot, onLog),
    fromBranch: explicitBase ?? (await readCurrentBranch(projectRoot)),
  };
}

/** Stream a hub create job, answering its repo approval here (see watchJobApprovals). */
async function streamHubCreate(
  client: HubApiClient,
  jobId: string,
  args: CloudAgentViaHubArgs,
): ReturnType<typeof streamJobToCompletion> {
  const { onStatus, onLog } = args;
  const stop = watchJobApprovals(client, jobId, {
    carryYes: args.carryYes === true || process.env.AGENTBOX_CARRY_YES === '1',
    ...(args.ask ? { ask: args.ask } : {}),
    onStatus: (line) => {
      onStatus?.(line);
      onLog?.(line);
    },
  });
  try {
    return await sayJobContinuesOnInterrupt('create', jobId, () =>
      streamJobToCompletion(client, jobId, {
        onLine: hubLogSink(onStatus, onLog) ?? (() => {}),
        onStatus: (s) => onStatus?.(`remote hub: ${s}`),
        // Surface a re-login URL rather than block-prompt under the caller's
        // spinner (a cold create runs no agent; a background `-i` run has no one
        // at the terminal to paste the code).
        onLoginPrompt: async (url) => {
          onStatus?.(`Claude re-login required — open ${url}`);
          return null;
        },
      }),
    );
  } finally {
    stop();
  }
}

/**
 * The hub's job log is timestamped per line (`<iso> <text>`) because it is also
 * read as a file after the fact. On a live status line the timestamp is just
 * width — the full line still goes to the command log.
 */
function withoutTimestamp(line: string): string {
  return line.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+/, '');
}

/**
 * The `opts` bag both hub-create shapes send. Absent fields mean "the control
 * box's own config decides", so an empty bag is omitted entirely rather than
 * sent as `{}` — `persistent: false` there would override the user's
 * `box.persistent`, and `borrowCredentials: []` says nothing an absent field
 * does not already say.
 */
/**
 * The request's `opts`, or nothing at all when there is nothing to say —
 * an absent bag leaves every decision to the control box's own config, which is
 * the right answer for what the caller never asked about.
 */
function hubOpts(
  opts: HubWireCreateOpts | undefined,
  persistent: boolean | undefined,
  borrowCredentials: readonly string[] | undefined,
  accounts?: Readonly<Record<string, string>>,
): { opts?: HubWireCreateOpts } {
  const merged: HubWireCreateOpts = {
    ...(opts ?? {}),
    ...(persistent !== undefined ? { persistent } : {}),
    ...(borrowCredentials?.length ? { borrowCredentials: [...borrowCredentials] } : {}),
    ...(accounts && Object.keys(accounts).length > 0 ? { accounts: { ...accounts } } : {}),
  };
  return Object.keys(merged).length > 0 ? { opts: merged } : {};
}

/**
 * Wire the worker's log into both sinks: the live status line (timestamp
 * stripped) and the command-log transcript (verbatim).
 */
export function hubLogSink(
  onStatus: ((line: string) => void) | undefined,
  onLog: ((line: string) => void) | undefined,
): ((line: string) => void) | undefined {
  if (!onStatus && !onLog) return undefined;
  return (line) => {
    onStatus?.(withoutTimestamp(line));
    onLog?.(line);
  };
}

/** A box the hub built for another member (`--owner`): not this caller's to adopt or attach. */
export interface HubBoxForOther {
  forOther: true;
  id: string;
  name: string;
  owner: string;
}

/**
 * Create the box on the control box, then adopt it locally. Returns the adopted
 * `BoxRecord` ready to attach, or `null` when the control box isn't fully
 * configured for it (no admin token / no git `origin`) so the caller can fall
 * back to a local build. Throws when the enqueued create job fails. A box built
 * for another member (`--owner`) is theirs to attach: it comes back as
 * `HubBoxForOther`, not adopted.
 */
export async function createCloudBoxViaHubAndAdopt(
  args: CloudAgentViaHubArgs,
): Promise<BoxRecord | HubBoxForOther | null> {
  const { providerName, remoteHost, projectRoot, agent, name, persistent } = args;
  const { borrowCredentials, accounts, opts: boxOpts, onStatus, onLog } = args;
  const prep = await prepareHubCreate(args);
  if (!prep) return null;
  const { client, apiTarget, custody } = prep;
  // Inside a claude/codex session the box groups under that session on the hub.
  const manager = await registerCurrentSession(client);
  const { jobId } = await client.createBox({
    ...(manager ? { managerId: manager.managerId } : {}),
    ...(args.tasks ? { tasks: args.tasks } : {}),
    ...ownerFields(args.owner),
    ...prep.repoBody,
    provider: providerSpecFor(providerName, remoteHost),
    agent,
    name: name?.trim() || undefined,
    ...(prep.fromBranch ? { fromBranch: prep.fromBranch } : {}),
    ...hubOpts(boxOpts, persistent, borrowCredentials, accounts),
    // COLD create: the worker builds the box without starting the agent — this PC
    // adopts it and the agent launches on attach.
    startAgent: false,
  });
  onStatus?.('enqueued on the remote hub');
  const res = await streamHubCreate(client, jobId, args);
  if (res.status !== 'done') {
    // The hub's own message (the worker's error): a stack of this throw site
    // says nothing about it.
    throw new UserFacingError(
      `create job failed: ${res.detail ?? res.job?.error ?? 'unknown error'}`,
    );
  }
  const boxId = res.job?.boxId;
  if (!boxId) throw new Error('the control box created the box but returned no id to adopt');
  if (args.owner?.trim()) {
    // Never adopted or attached here, whatever `access` says (an operator key
    // may attach anywhere): the box runs in its owner's context. The owner the
    // hub RECORDED is what is reported, so a hub that ignored the field shows.
    const box = (await client.resolveBox(boxId)).find((b) => b.id === boxId);
    return {
      forOther: true,
      id: boxId,
      name: box?.name ?? boxId,
      owner: box?.owner?.name ?? 'nobody (this hub records no box owners)',
    };
  }

  return adoptCreatedHubBox({
    client,
    apiTarget,
    custodyAdminToken: custody.adminToken,
    boxId,
    cwd: projectRoot,
    log: onLog ?? ((): void => {}),
  });
}

/**
 * Materialize a box the control box just created as a local record on THIS
 * machine, the one that asked for it — so attach, `cp` and the host-reach relay
 * know it as theirs instead of meeting it as a stranger (which made its first
 * copy ask and then adopt its own box). Shared by `agentbox <agent>` and
 * `agentbox create` routed through the hub.
 */
export async function adoptCreatedHubBox(args: {
  client: HubApiClient;
  apiTarget: { url: string; apiKey: string };
  custodyAdminToken: string;
  boxId: string;
  /** The project folder the box was created from, so the record links to it. */
  cwd: string;
  log: (line: string) => void;
}): Promise<BoxRecord> {
  // Resolve it server-side via `GET /api/v1/boxes?ref=` (Step 4) rather than the
  // admin store, then adopt. Require the EXACT id — never fall back to the first
  // of an ambiguous/mismatched match set, or an adopt + SSH-config could target
  // the wrong box.
  const box = (await args.client.resolveBox(args.boxId)).find((b) => b.id === args.boxId);
  if (!box) {
    throw new Error(`the control box created box ${args.boxId} but it is not resolvable to adopt`);
  }
  // SSH-key pull rides the hub's /api/v1 custody now (Step 10): the API key passes
  // the proxy gate and the admin token is the elevated credential a control box's
  // byte-read needs (#291). We hold both here, so hand both to the client; a box
  // whose custody has no key is still adopted with `sshKeysMissing` flagged.
  const adopted = await adoptHubBox({
    box,
    custody: new CustodyClient({
      url: args.apiTarget.url,
      apiKey: args.apiTarget.apiKey,
      adminToken: args.custodyAdminToken,
    }),
    controlPlaneUrl: args.apiTarget.url,
    cwd: args.cwd,
    log: args.log,
  });
  return adopted.record;
}

export interface AgentJobViaHubArgs extends CloudAgentViaHubArgs {
  /** The seed prompt — its presence tells the worker to START the agent in-box. */
  prompt: string;
  /** Fully-processed agent args (post-`--`, incl. skip-permissions). */
  agentArgs?: string[];
}

export interface AgentJobViaHubResult {
  /** The created box id, when the box was provisioned (even if the agent then failed). */
  boxId?: string;
  /** Set when the job failed — a create failure, or the agent failing to start. */
  error?: string;
}

/**
 * Enqueue a background `-i` run on the control box: the resident worker creates
 * the box AND starts the agent detached with the seed prompt, so the whole run
 * lives on the VPS (laptop off). Polls to a terminal state and returns the box
 * id + any error — no adopt/attach (it runs on the hub). Returns `null` when the
 * control box isn't fully configured (no admin token / no git origin), so the
 * caller can fall back to the local queue.
 */
export async function enqueueAgentJobViaHub(
  args: AgentJobViaHubArgs,
): Promise<AgentJobViaHubResult | null> {
  const { providerName, remoteHost, agent, name, persistent, prompt, agentArgs } = args;
  const { borrowCredentials, accounts, opts: boxOpts, onStatus } = args;
  const prep = await prepareHubCreate(args);
  if (!prep) return null;
  const { client } = prep;
  // Inside a claude/codex session the box groups under that session on the hub.
  const manager = await registerCurrentSession(client);
  const { jobId } = await client.createBox({
    ...(manager ? { managerId: manager.managerId } : {}),
    ...(args.tasks ? { tasks: args.tasks } : {}),
    ...ownerFields(args.owner),
    ...prep.repoBody,
    provider: providerSpecFor(providerName, remoteHost),
    agent,
    name: name?.trim() || undefined,
    ...(prep.fromBranch ? { fromBranch: prep.fromBranch } : {}),
    ...hubOpts(boxOpts, persistent, borrowCredentials, accounts),
    // The seed prompt tells the worker to start the agent detached in-box; the
    // processed argv (skip-permissions etc.) rides `agentArgs` end-to-end.
    prompt,
    agentArgs,
    startAgent: true,
  });
  onStatus?.('enqueued on the remote hub');
  const res = await streamHubCreate(client, jobId, args);
  // A failed job with a boxId means the box was created but the agent didn't
  // start (e.g. creds rejected) — surface the error but keep the box id.
  return {
    boxId: res.job?.boxId,
    error: res.status === 'done' ? undefined : (res.detail ?? res.job?.error),
  };
}
