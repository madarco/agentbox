import type {
  TenantFilter,
  TenantScope,
  GitIdentity,
  LifecycleErrorCategory,
  LlmProxyRecord,
  SkillSelection,
  StepTiming,
} from '@agentbox/core';
import type { BoxStatusSnapshot } from '../status-store.js';
import type { BoxRegistration, GitRpcResult, PromptAskEvent, RelayEvent } from '../types.js';

/**
 * A pending (or answered) host-action approval, persisted so it survives across
 * stateless function invocations. The blocking laptop relay keeps using the
 * in-process `PendingPrompts`; the hosted control plane (poll mode) parks these
 * rows instead: the box's `/rpc` returns `202 {promptId}`, the human answers via
 * `/admin/prompts/answer`, and the box polls `/rpc/status/:id` until the row is
 * answered — at which point the approved action runs and its result is cached
 * on the row (`result`) so re-polls are idempotent.
 */
export interface PromptRow {
  id: string;
  boxId: string;
  /** What to show the approver (message/detail/context). */
  ev: PromptAskEvent;
  /** The originating `/rpc` method + params, re-dispatched on approval. */
  method: string;
  params: unknown;
  status: 'pending' | 'answered';
  answer?: 'y' | 'n';
  cancelled?: boolean;
  /** Cached result of the approved action (set once executed). */
  result?: GitRpcResult;
  createdAt: string;
  /** ISO-8601 auto-expiry; a poll past this resolves as denied. */
  expiresAt?: string;
  /** The box owner's user id when the prompt was asked, on a hub with users. */
  ownerUserId?: string;
}

/** One repo of a several-repo create (docs/plans/multi-repo-plan.md §4.3). */
export interface CreateJobRepo {
  /** Credential-free origin, checked by the hub at enqueue. */
  url: string;
  /** Its folder under `/workspace`, one segment. */
  path: string;
  /** Branch or tag the box branch forks from (default: the repo's HEAD). */
  base?: string;
  /** The box's primary repo (its `Box.branch`, `originUrl`). Exactly one entry has it. */
  primary?: true;
}

/** What `POST /remote/boxes` asks the control plane to create. */
export interface CreateJobRequest {
  /**
   * Repo origin URL the new box's workspace is cloned from (via a leased token).
   * With `repos`, the primary's URL, so readers that know one repo still work.
   */
  repoUrl: string;
  /**
   * Several repos, each cloned into `/workspace/<path>` (the folder layout, no
   * repo at `/workspace`). Absent: `repoUrl` alone, cloned at the root.
   */
  repos?: CreateJobRepo[];
  /**
   * The multi-repo project the box belongs to (an `mr-` id). Stamped on the
   * box's registration so the hub groups it there, and keys its checkpoints.
   */
  projectId?: string;
  /**
   * `repos` is a subset of the project's list, decided when the job was queued
   * (the project's list may change before it runs). Labels its checkpoints.
   */
  projectSubset?: true;
  /**
   * The box's top `agentbox.yaml`, sent by a PC creating from its folder of
   * clones (multi-repo plan §4.4): written instead of the project's stored
   * file. Only with `repos`.
   */
  config?: string;
  /**
   * `repoUrl`'s repo key as the REQUESTING machine computed it, its
   * `~/.ssh/config` aliases expanded. The PC filed the seed under this key's
   * slug and the box registers with it; the worker cannot recompute it.
   */
  repoKey?: string;
  /**
   * The origin exactly as the requesting PC's checkout spells it, when that is
   * an `~/.ssh/config` alias and `repoUrl` carries the PC's expansion
   * (`git@github-work:o/r` vs `git@github.com:o/r`). The hub cannot resolve the
   * alias; it names it when the clone fails, since the alias usually selects a
   * key the hub's credential is not. See docs/ssh-alias-remotes-plan.md.
   */
  repoUrlAsWritten?: string;
  /**
   * The PC that asked for the box (its machine id, label and checkout), so the
   * box registers with that PC as its origin machine rather than none: the
   * worker builds from a throwaway clone. The hub takes `machineId` from the
   * caller's verified device token when there is one.
   */
  requester?: { machineId: string; label?: string; folder?: string };
  /**
   * The project's folder inside the repo (`packages/api`), when the requester's
   * project root is not the repo's top level. Part of the box's checkpoint key,
   * so two projects of one repo never see each other's checkpoints. Absent =
   * the repo root (and what an older client sends). docs/hub-checkpoints-plan.md.
   */
  projectSubdir?: string;
  /** Cloud provider to create the box on (e.g. 'e2b', 'vercel', 'daytona', 'hetzner'). */
  provider: string;
  /** Base branch to fork the box's `agentbox/<name>` branch from (default: repo HEAD). */
  branch?: string;
  /** Desired box name (default: generated). */
  name?: string;
  /** Agent to launch (e.g. 'claude'). The worker starts it detached when a
   * `prompt` is set (a background `-i` run); otherwise it's a registration hint. */
  agent?: string;
  /** Initial prompt to seed the agent with. Its presence is what makes the
   * worker start the agent in-box (vs. a "cold" create the PC attaches later). */
  prompt?: string;
  /** Fully-processed agent args (post-`--`, incl. skip-permissions) the CLI
   * computed from its config, so the worker needs no CLI/config to launch. */
  agentArgs?: string[];
  /**
   * Start the agent in-box even without a `prompt`. A hub web-UI create wants a
   * box with its agent already running (that is what the local queue path does),
   * but has no seed prompt to imply it — the prompt-presence rule alone would
   * hand back a box with a dead session.
   */
  startAgent?: boolean;
  /**
   * Box-shaping create flags the CLI resolved (mirrors the local file-queue
   * path's `createOpts`), so a control-box create honors them instead of silently
   * dropping them. Only the flags that map to direct `provider.create` args are
   * carried here — VM sizing (`--size`/`--location`/`--inbound`) needs the CLI's
   * provider-specific sizing helper, which isn't available worker-side, so those
   * fall back to the control box's own config (consistent with `prepare`).
   */
  opts?: CreateJobRequestOpts;
}

/** Box-shaping create flags a control-box create honors (see CreateJobRequest.opts). */
/**
 * Every create option that is meaningful on a machine that is not the one that
 * asked for the box.
 *
 * THE list, not a list: the hub's control-plane mapping picks by it rather than
 * naming fields by hand, so widening is one key here instead of an edit in four
 * files — three of which nobody remembers to make. A `size` that reached the
 * CLI, the job type and the worker but not the mapping is what this exists to
 * prevent.
 *
 * What is NOT here: docker-only knobs (limits, the shared cache, portless) and
 * host-local ones (carry metadata, the env-file pick list, attach placement).
 * They are not portable, and the CLI warns rather than pretending.
 */
export const PORTABLE_CREATE_OPT_KEYS = [
  'snapshot',
  'snapshotSource',
  'image',
  'withPlaywright',
  'withEnv',
  'vnc',
  'persistent',
  'bundleDepth',
  'build',
  'credentialSync',
  'borrowCredentials',
  'skills',
  'mcp',
  'accounts',
  'size',
  'location',
  'inbound',
  'useBranch',
  'sessionName',
  'imageRegistry',
  'providerOptions',
  'gitIdentity',
  'dangerouslySkipPermissions',
  'remoteControl',
] as const;

export type PortableCreateOptKey = (typeof PORTABLE_CREATE_OPT_KEYS)[number];

export interface CreateJobRequestOpts {
  /**
   * The submitter's explicit `--[no-]dangerously-skip-permissions`. Recorded on
   * the box so a restart follows it; never applied again (`agentArgs` already
   * carries the flag when it is on).
   */
  dangerouslySkipPermissions?: boolean;
  /**
   * The submitter's own `--remote-control`. Recorded on the box so a restart
   * keeps it; never applied again (`agentArgs` already carries the flag).
   */
  remoteControl?: boolean;
  /** Start from this checkpoint (CLI `--snapshot`). */
  snapshot?: string;
  /**
   * Where `snapshot` came from: the `--snapshot` flag (`flag`: a ref the hub
   * cannot find fails the create) or the PC's configured default (`default`: a
   * missing ref falls back to the base image, with a warning). Absent (an older
   * client) is treated as `default`.
   */
  snapshotSource?: 'flag' | 'default';
  /** Box image override (`--image`). */
  image?: string;
  withPlaywright?: boolean;
  withEnv?: boolean;
  vnc?: boolean;
  /** `--persistent` / `--no-persistent`: always-on box (config `box.persistent`). */
  persistent?: boolean;
  /** Cap commits in the cloud-seed git bundle (`--bundle-depth`). */
  bundleDepth?: number;
  /** `--build`: force a local base build instead of pulling. */
  build?: boolean;
  /** `--no-credential-sync` → false. */
  credentialSync?: boolean;
  /**
   * Other agents' host logins to seed as model auth (`--model-auth`). The
   * SELECTION travels, never the secret: the bytes reach the control box
   * separately, through `hub credentials push` -> custody -> the worker's
   * `seedHostBackupsFromCustody`, so the worker resolves the USER's login
   * rather than whatever the VPS happens to hold.
   */
  borrowCredentials?: string[];
  /** Library skill selection (`--skills`, `--skip-skills`, `--no-skills`). Portable. */
  skills?: SkillSelection;
  /** Library MCP server selection (`--mcp`, `--skip-mcp`, `--no-mcp`). Portable. */
  mcp?: SkillSelection;
  /**
   * Named LLM account per agent, resolved by the hub at enqueue against its own
   * account store (llm-accounts Phase 3). Becomes `CreateBoxRequest.accounts`.
   */
  accounts?: Record<string, string>;
  /**
   * The hub egress proxy, resolved by the hub at enqueue against its own
   * address (llm-accounts Phase 7). Becomes `CreateBoxRequest.llmProxy`. Not a
   * portable key: a client sends a mode, never an upstream.
   */
  llmProxy?: LlmProxyRecord;
  /**
   * VM size and location for a cloud box (`--size`/`--location`, or the
   * project's `box.size<Provider>` / `box.<provider>Location`).
   *
   * Resolved by the machine that SUBMITS, because only it has the project's
   * config: a control box holds no checkout and no
   * `~/.agentbox/projects/<hash>/config.yaml`, so a size left out of the request
   * is not "the project's", it is the provider's default.
   */
  size?: string;
  location?: string;
  /** Per-box firewall policy for a VPS provider (`--inbound`). */
  inbound?: string;
  /**
   * Reuse an existing branch instead of forking `agentbox/<name>`. The worker
   * must also CLONE it, or the box is seeded from a tree that has no such ref.
   */
  useBranch?: string;
  /** The agent's tmux/pty session name, so the submitter's attach can find it. */
  sessionName?: string;
  /** Registry the base image is pulled from (a `docker:<alias>` control box). */
  imageRegistry?: string;
  /**
   * The provider-shaped knobs the submitting machine resolved: size, location,
   * inbound, and the per-provider ones (`timeoutMs`, `networkPolicy`,
   * `sandboxClass`, DigitalOcean's `project`).
   *
   * Carried as one blob rather than enumerated key by key, because the
   * enumeration is what keeps going stale — a hub-created Vercel box ignored
   * `box.vercelTimeoutMs` for exactly that reason. The hub merges its own
   * (`extraInboundCidrs`, `remoteHost`) on top; those are never taken from a
   * client, since one of them opens a firewall.
   */
  providerOptions?: Record<string, string | number | boolean>;
  /**
   * The requester's effective committer identity (`git -C <project> config
   * user.name/user.email`). The worker's own git config is the hub machine's,
   * which is nobody's: without this every hub-built box commits as the generic
   * agentbox identity. Absent = the hub's `git.identity*` default, then the
   * worker machine's config.
   */
  gitIdentity?: GitIdentity;
}

/**
 * A finished create job's outcome. Stored as one JSON value, so the Phase 1
 * fields (docs/sandbox-benchmark-plan.md) need no column.
 */
export interface CreateJobResult {
  boxId?: string;
  error?: string;
  /** `error`'s category. */
  errorCategory?: LifecycleErrorCategory;
  /** Per-step timings, in order. */
  steps?: StepTiming[];
  /**
   * Things the create did differently from what was asked, for the requester to
   * print (a configured default checkpoint the hub does not have, …).
   */
  warnings?: string[];
}

/** What {@link Store.assignUnowned} changed. */
export interface UnownedAssigned {
  boxes: number;
  jobs: number;
  prompts: number;
}

/** A durable box-creation job (the hosted plane's create queue). */
export interface CreateJobRow {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  request: CreateJobRequest;
  /** Set when done/failed. */
  result?: CreateJobResult;
  /** Worker id that claimed it (running). */
  claimedBy?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** The organization and team the job was enqueued for, so its box registers there. */
  tenant?: TenantScope;
  /** Whose box it builds, on a hub with users; the box registers with it. */
  ownerUserId?: string;
  /** Who enqueued it (the caller's own identity, never a request field). */
  createdByUserId?: string;
  /** Whose tasks it builds the box for, when not the creator's (set by the hub). */
  triggeredByUserId?: string;
}

/**
 * The relay's persisted-state seam.
 *
 * Historically the relay held all its state in process memory (`BoxRegistry`,
 * `EventBuffer`, `BoxStatusStore`, …). That is fine for the laptop loopback
 * relay — one always-on process — but a control plane that runs on serverless
 * functions (or a horizontally-scaled container) has no shared process memory,
 * so its state must live in an external store. `Store` is the interface every
 * relay handler talks to; the deployment chooses the implementation:
 *
 *   - {@link MemoryStore}   — wraps the in-memory structures; the laptop relay
 *                             default and the unit-test default (zero behavior
 *                             change vs the pre-seam relay).
 *   - PostgresStore (Phase 1) — Vercel / self-host hosted control plane.
 *   - RemoteStore  (Phase 4b) — a federated laptop relay forwarding its state
 *                             to a hosted control plane over HTTP.
 *
 * Every method is async so the same handler code runs over an in-memory map or
 * a SQL round-trip without change. Phase 0 covers boxes + events + status; the
 * prompt mailbox (Phase 2), host-initiated tokens (Phase 3), and the box-create
 * job queue (Phase 5) extend this interface in their own phases.
 *
 * Tenancy: every method takes a trailing, optional scope. A write that adds a
 * row stamps its `TenantScope`; every other call takes a `TenantFilter` and
 * only sees rows of that organization. Both default to `DEFAULT_TENANT_SCOPE`,
 * so the relay and the box daemons, which pass nothing, behave as before. A
 * read across organizations names `ALL_ORGANIZATIONS`. Teams are stamped and
 * never filtered on. Row ids (box, event, prompt, job) stay globally unique.
 */
export interface Store {
  /**
   * Create/upgrade the backing tables. Durable stores (Postgres, SQLite) only —
   * the in-memory and remote stores have nothing to migrate, hence optional.
   * Idempotent; safe to call on every boot.
   */
  migrate?(): Promise<void>;

  // --- boxes (was BoxRegistry) ---
  registerBox(reg: BoxRegistration, scope?: TenantScope): Promise<void>;
  getBox(boxId: string, filter?: TenantFilter): Promise<BoxRegistration | undefined>;
  /** Returns the registration whose token matches, or null. */
  authenticateBox(token: string, filter?: TenantFilter): Promise<BoxRegistration | null>;
  listBoxes(filter?: TenantFilter): Promise<BoxRegistration[]>;
  forgetBox(boxId: string, filter?: TenantFilter): Promise<boolean>;
  countBoxes(filter?: TenantFilter): Promise<number>;
  /**
   * The organization and team a box is registered under, in whichever
   * organization; undefined for a box the store does not know. Optional: a
   * remote plane may predate it (`tenantOfBox` then answers the default).
   */
  boxTenant?(boxId: string): Promise<TenantScope | undefined>;
  /**
   * Give every box, create job and prompt with no owner to `userId`, in every
   * organization: the one-time upgrade of a hub that gained users. Durable
   * stores only; a box's registration `data` is updated with its column.
   */
  assignUnowned?(userId: string): Promise<UnownedAssigned>;

  // --- events (was EventBuffer) ---
  /**
   * The event cap trims the oldest rows of every organization: it bounds the
   * table, not one tenant's share of it.
   */
  appendEvent(
    input: Omit<RelayEvent, 'id' | 'receivedAt'>,
    scope?: TenantScope,
  ): Promise<RelayEvent>;
  /** Events with id > since. If `boxId` is given, filters to that box. */
  listEvents(since: number, boxId?: string, filter?: TenantFilter): Promise<RelayEvent[]>;
  countEvents(filter?: TenantFilter): Promise<number>;

  // --- status (was BoxStatusStore) ---
  setStatus(
    boxId: string,
    name: string,
    projectIndex: number | undefined,
    status: BoxStatusSnapshot,
    scope?: TenantScope,
  ): Promise<void>;
  getStatus(boxId: string, filter?: TenantFilter): Promise<BoxStatusSnapshot | undefined>;
  deleteStatus(boxId: string, filter?: TenantFilter): Promise<void>;
  /**
   * Every box's latest status snapshot in one round-trip (avoids N+1 over
   * `listBoxes` + per-box `getStatus`). The hub UI renders every box's live
   * status from this; promoted onto the interface in phase 4 so the hub can
   * read statuses without knowing the concrete backend.
   */
  listStatuses(filter?: TenantFilter): Promise<Array<{ boxId: string; status: BoxStatusSnapshot }>>;

  // --- prompt mailbox (poll-mode approvals; Phase 2) ---
  createPrompt(row: PromptRow, scope?: TenantScope): Promise<void>;
  getPrompt(promptId: string, filter?: TenantFilter): Promise<PromptRow | null>;
  /** pending → answered. Idempotent: returns true only on the first transition. */
  answerPrompt(
    promptId: string,
    answer: 'y' | 'n',
    cancelled?: boolean,
    filter?: TenantFilter,
  ): Promise<boolean>;
  listPendingPrompts(boxId: string, filter?: TenantFilter): Promise<PromptRow[]>;
  /** Cache the executed result of an approved action (idempotent re-polls). */
  setPromptResult(promptId: string, result: GitRpcResult, filter?: TenantFilter): Promise<void>;

  // --- box-create job queue (Phase 5; hosted plane only, hence optional —
  // the federated laptop's RemoteStore omits these, only the plane creates boxes) ---
  enqueueCreateJob?(job: CreateJobRow, scope?: TenantScope): Promise<void>;
  getCreateJob?(id: string, filter?: TenantFilter): Promise<CreateJobRow | null>;
  /**
   * Recent jobs, newest first. The plane's queue is otherwise only addressable
   * by id, so a PC that enqueued a background run has no way to see what else is
   * in flight — `agentbox queue list` would show only its own local jobs.
   */
  listCreateJobs?(
    opts?: {
      limit?: number;
      status?: Array<CreateJobRow['status']>;
    },
    filter?: TenantFilter,
  ): Promise<CreateJobRow[]>;
  /** Atomically claim the oldest queued job (→ running), or null when none. */
  claimNextCreateJob?(workerId: string, filter?: TenantFilter): Promise<CreateJobRow | null>;
  completeCreateJob?(
    id: string,
    status: 'done' | 'failed',
    result: CreateJobResult,
    filter?: TenantFilter,
  ): Promise<void>;

  // --- retention (durable stores only; the laptop's memory is process-lifetime).
  // A resident control box runs forever, so answered prompts + finished jobs must
  // be swept or the tables only grow. Both return the number of rows removed. ---
  /** Delete answered prompts (and expired-past-`expires_at` rows) older than `beforeIso`. */
  prunePrompts?(beforeIso: string, filter?: TenantFilter): Promise<number>;
  /** Delete done/failed create jobs whose `finishedAt` is older than `beforeIso`. */
  pruneCreateJobs?(beforeIso: string, filter?: TenantFilter): Promise<number>;
}
