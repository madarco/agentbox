// Boxes: create them, read them, run their lifecycle, git, services, accounts,
// checkpoints and backups; and the jobs that build them. Served at
// /api/v1/{boxes,jobs}/* and /api/rpc/{boxes,jobs}/*.
//
// Inputs reach the handlers as sent (`asReturned`): `app/(boxes)/lib/input.ts`
// checks a body after the route's own gates, in the route's own words, and some
// refusals carry `details`, which a schema failure cannot. The schemas here
// document and type them. Outputs pass through too: a box row is built from
// several sources whose keys and key order differ.
//
// Three routes stay plain handlers, described in `app/(boxes)/lib/openapi.ts`:
// the event streams (`/boxes/{id}/stream`, `/jobs/{id}/logs`) and
// `/boxes/{id}/logs`, which answers JSON or a stream.
import { z } from 'zod';
import { asReturned } from './as-returned.js';
import { hubContract } from './base.js';
import { perfTurnGroupSchema } from './benchmarks.js';
import { describe as describeMini } from 'zod/mini';
import { apiErrors } from './errors.js';
import { boxDisplayNameInput } from './forms.js';
import { branchListSchema, PROJECT_CONFIG_MAX_BYTES } from './projects.js';
import { gitIdentitySchema } from './system.js';
import { boxMcpServerSchema, boxMcpStatusSchema, boxMcpSyncSchema } from './mcp.js';
import { accessSchema, ownerFields, triggeredByField, userRefSchema } from './owners.js';

const isoDate = z.iso.datetime();

/** core's LIFECYCLE_STEPS (a hub test pins the two equal). */
export const LIFECYCLE_STEP_NAMES = [
  'preflight',
  'image',
  'prepare-workspace',
  'provision',
  'seed-workspace',
  'install-agents',
  'push-credentials',
  'carry',
  'bootstrap',
  'register',
  'clone-repo',
  'agent-login',
  'agent-relogin',
  'agent-start',
  'restore',
  'finalize',
  'start',
  'stop',
  'pause',
  'resume',
  'checkpoint',
  'push',
] as const;

/** core's LIFECYCLE_ERROR_CATEGORIES (pinned likewise). */
export const LIFECYCLE_ERROR_CATEGORY_NAMES = [
  'capacity',
  'config',
  'quota',
  'auth',
  'network',
  'timeout',
  'image',
  'provider-5xx',
  'agent-login',
  'oom',
  'unknown',
] as const;

export const perfMinMaxAvgSchema = z.object({ min: z.number(), avg: z.number(), max: z.number() });

export const perfBucketSchema = z.object({
  minute: isoDate.describe('Start of the UTC minute.'),
  n: z.int().describe('Samples folded in.'),
  dtMs: z.int().describe('Sum of the sample windows, ms.'),
  cpus: z.number(),
  cpuSrc: z.enum(['quota', 'nproc']),
  busy: perfMinMaxAvgSchema,
  steal: perfMinMaxAvgSchema,
  iow: perfMinMaxAvgSchema,
  use: perfMinMaxAvgSchema.optional(),
  cpuMs: z.int().describe('CPU ms the box used in the minute.'),
  periods: z.int().describe('cgroup CPU quota periods (`nr_periods`).').optional(),
  thr: z
    .int()
    .describe(
      'cgroup periods throttled (`nr_throttled`). `thr / periods` is the share of quota periods the box was throttled in: the stall signal to compare across boxes.',
    )
    .optional(),
  thrMs: z
    .int()
    .describe(
      'cgroup `throttled_usec` in ms. NOT wall time: the kernel adds the throttled time of each CPU run queue, so it sums across every CPU the cgroup ran on and can exceed `dtMs`. Compare `thr / periods` instead.',
    )
    .optional(),
  psi: z
    .record(
      z.string(),
      z.object({ some: perfMinMaxAvgSchema.optional(), full: perfMinMaxAvgSchema.optional() }),
    )
    .describe(
      'PSI avg10 per resource (`cpu`, `io`, `mem`), each `{some, full}`; absent where the kernel has none (E2B).',
    )
    .optional(),
  disk: z
    .object({
      dev: z.string().nullable().optional(),
      rB: z.int().optional(),
      wB: z.int().optional(),
      rOps: z.int().optional(),
      wOps: z.int().optional(),
    })
    .optional(),
  load1: perfMinMaxAvgSchema,
  memAvailMiB: perfMinMaxAvgSchema.optional(),
  memTotalMiB: z.int().optional(),
  memSrc: z
    .enum(['cgroup', 'meminfo'])
    .describe(
      "`cgroup` under a cgroup memory limit: total = `memory.max`, available = total minus (`memory.current` - `inactive_file`), the `docker stats` formula, swap from `memory.swap.*`. `meminfo` otherwise (a VM, or a container with no limit, where the numbers are the host's).",
    )
    .optional(),
  swapUsedMiB: perfMinMaxAvgSchema.optional(),
  swapTotalMiB: z.int().optional(),
  tasks: z
    .record(z.string(), z.int())
    .describe('Samples per supervisor state: `boot`, `idle`, `failed`.'),
  agent: z
    .record(z.string(), z.int())
    .describe('Samples per agent state: `working`, `idle`, `none`.'),
  scoreSamples: z.int().describe('Samples whose window had the work score running.').optional(),
  costUs: perfMinMaxAvgSchema,
  agentShare: z
    .object({
      working: z.number().optional(),
      model: z.number().optional(),
      tools: z.number().optional(),
      idle: z.number().optional(),
    })
    .describe(
      'Share of the minute (0-1) the agent was working, waiting on the model (inside a turn generation), on tools (working minus model), or idle. Benchmark Phase 3; absent without agent samples.',
    )
    .optional(),
});

export const boxPerfSchema = z.object({
  boxId: z.string(),
  since: isoDate,
  until: isoDate,
  retentionDays: z.int(),
  buckets: z.array(perfBucketSchema),
  minTokens: z.int().optional(),
  throughput: z.array(perfTurnGroupSchema).optional(),
  turns: z
    .array(
      z.object({
        minute: isoDate,
        agent: z.string(),
        model: z.string().nullable(),
        outputTokens: z.int(),
        durationMs: z.int(),
        tps: z.number(),
        ttftMs: z.int().optional(),
      }),
    )
    .optional(),
  scores: z.array(
    z.object({ at: isoDate, score: z.number().describe('256000 / ms'), ms: z.number() }),
  ),
});

export const boxSchema = z.object({
  id: z.string(),
  managerId: z
    .string()
    .describe(
      'The manager session that created this box. Absent for a box made from the web UI or the tray, and on a hosted hub.',
    )
    .optional(),
  projectId: z.string(),
  projectName: z
    .string()
    .describe(
      "What to call the box's project: the folder's name, or `owner/repo` when the project has no folder (a worker-built box, an adopted one), with a parent folder added where two projects would share a name. Equals the `name` of the project `projectId` in GET /projects. Absent on older hubs.",
    )
    .optional(),
  repo: z.string().optional(),
  branch: z.string().optional(),
  task: z.string().optional(),
  agent: z.string(),
  status: z.enum(['running', 'paused', 'stopped', 'creating', 'error']),
  createdAt: z.number().optional(),
  lastActivity: z.number().optional(),
  host: z.string().optional(),
  size: z
    .string()
    .describe(
      "The size the box was created with, in the provider's own grammar (hetzner server type, DigitalOcean size slug, daytona cpu-mem-disk, vercel vCPUs). Absent when not recorded (docker, or a box created with the provider default).",
    )
    .optional(),
  location: z
    .string()
    .describe(
      'Where the box runs, as the provider names it (hetzner location, DigitalOcean region, daytona region). The landed location: hetzner can fail over from the one asked for. Absent when the provider has no location or it was not recorded.',
    )
    .optional(),
  readyAt: z
    .number()
    .describe(
      'Epoch ms the create finished, agent start included; readyAt - createdAt is the boot time. Absent on boxes created before it was recorded.',
    )
    .optional(),
  commits: z.number().nullable().optional(),
  filesTouched: z.number().nullable().optional(),
  error: z.string().nullable().optional(),
  displayName: z
    .string()
    .nullable()
    .describe('Cosmetic user-set label (rename); null when unset')
    .optional(),
  webUrl: z
    .string()
    .nullable()
    .describe('Host-openable web-service URL; null when absent/unreachable (e.g. paused)')
    .optional(),
  vncUrl: z
    .string()
    .nullable()
    .describe('Host-openable VNC desktop URL; null when absent/unreachable')
    .optional(),
  state: z
    .enum(['running', 'paused', 'stopped', 'missing', 'destroyed'])
    .describe(
      'Raw provider runtime state (host topology only). Absent on synthetic creating/error rows — presence distinguishes a real box whose agent errored from a failed create job.',
    )
    .optional(),
  name: z.string().optional(),
  provider: z
    .string()
    .describe("Raw provider id ('docker', 'daytona', …; plugin ids possible)")
    .optional(),
  projectRoot: z
    .string()
    .describe(
      'Absolute host path of the project. Host topology only — never emitted by the hosted plane',
    )
    .optional(),
  projectIndex: z.number().optional(),
  vncEnabled: z.boolean().optional(),
  gitWorktrees: z
    .array(z.object({ kind: z.string().optional(), branch: z.string().optional() }))
    .optional(),
  hasGit: z
    .boolean()
    .describe(
      'Does the box workspace have a git repo at all? `false` means there is no worktree and no branch, and a client should HIDE its git UI (pull/push/checkout would all fail). Derived host-side on read from the recorded worktrees, else a `.git` probe of the project root, so cloud boxes — which record no worktrees — answer correctly. ABSENT is not `false`: the hosted plane and synthetic creating/error rows say nothing, and silence must be read as "show".',
    )
    .optional(),
  hostedHere: z
    .boolean()
    .describe(
      "This hub owns and runs the box itself, whether or not a control box is configured: a docker or remote-docker box it built, or a vz VM on its Mac. `false` for a cloud-provider box, a copy adopted from a control box, and a box known only through its registration. Read it only from the local hub's listing (a PC listing its own boxes beside a control box's). Absent on older hubs and on the hosted plane.",
    )
    .optional(),
  sshForwardLinks: z
    .boolean()
    .describe(
      "The box's web and VNC URLs are SSH forwards on the loopback of the machine whose hub resolves them (hetzner, digitalocean). A client on another machine than this hub must not open this hub's `GET /boxes/{id}/web` or `/vnc` answer: it asks the hub on ITS OWN machine (`agentbox hub target --json --all`, the `onThisMachine` entry) for the same box id, which opens its own forward and Portless route, and on `not_found` (no adopted copy there yet) runs `agentbox url <id> --print` / `agentbox screen <id> --print`, which adopt the box first. Absent for every other provider.",
    )
    .optional(),
  nativeScreen: z
    .boolean()
    .describe(
      "The box can open in a native window on the hub's Mac (`POST /boxes/{id}/display`) and be captured (`GET /boxes/{id}/screenshot`): a vz-macos or vz-omarchy box. Absent for every other box, a Linux vz box included (it is headless; its desktop is web VNC).",
    )
    .optional(),
  memory: z
    .object({
      usedMiB: z
        .number()
        .describe(
          "What the VM holds on the hub's Mac: its footprint, capped at the size plus 600 MiB of VZ overhead; a box restored from a save counts as that cap (a restore commits the whole guest).",
        ),
      sizeMiB: z.number().describe('The size the box was started with (`--size`).'),
      guestUsedMiB: z
        .number()
        .describe(
          "What the guest itself has in use (its total minus available memory), from the box's latest resource sample. Usually well under `usedMiB`: VZ does not take memory back from a guest. Absent when the box sent no sample in the last 3 minutes.",
        )
        .optional(),
    })
    .describe(
      "A running vz box's memory on the hub's Mac (vz, vz-omarchy, vz-macos). Nothing is given back until the box stops. Absent for every other box, a paused or stopped one, and when the box's helper does not answer.",
    )
    .optional(),
  supportsBackup: z
    .boolean()
    .describe(
      "The box's agent declares a state backup, so `POST /boxes/{id}/backup` captures its IDENTITY (gateway token, pairings, history) and not just a workspace. Present for a service bot (openclaw); absent for a coding-agent box.",
    )
    .optional(),
  ...ownerFields,
  ...triggeredByField,
  access: accessSchema.optional(),
  assignIncomplete: z
    .object({
      to: userRefSchema.describe('Who the reassign was moving the box to (already its `owner`).'),
      step: z
        .string()
        .describe(
          'The step that failed (`subscriptions`, `skills (check)`, ...). Absent when the hub stopped while it ran.',
        )
        .optional(),
      error: z.string().describe("The step's error."),
    })
    .optional()
    .describe(
      "A reassign of the box that did not finish every step: the owner has moved but the box may still run on the previous owner's subscriptions. Nobody attaches (`access.attach` false, `409 reassigning` from POST /boxes/{id}/attach) until a reassign finishes: assigning it to the same person again resumes the failed steps. Absent for every other box.",
    ),
  loginMismatch: z
    .array(z.object({ agent: z.string(), since: z.string() }))
    .optional()
    .describe(
      "Agents whose login in the box is not its account's (another person's or another subscription's). The hub never stores or fans out that login and puts the account's own back; the mark clears when the box reports a matching login.",
    ),
  pr: z
    .object({
      repo: z.string().describe('`owner/name`.'),
      number: z.number(),
      url: z.string().optional(),
      state: z.enum(['open', 'ready', 'merged', 'closed']),
    })
    .describe(
      "The box's pull request: matched in its workspace timeline by box id, else by the box branch against the PR head; the newest wins, an open one over a merged or closed one. `state` is the last GitHub sync's when the hub has one, else the log's. ABSENT means no data: no known PR, no workspace, or the hosted plane.",
    )
    .optional(),
  repos: z
    .array(
      z.object({
        path: z
          .string()
          .describe(
            '`.` for the repo at /workspace, else its folder under it (`web`). What `repo` on the git routes takes.',
          ),
        repoKey: z
          .string()
          .describe("The repo's identity (`github.com/owner/name`). Absent on old records.")
          .optional(),
        branch: z
          .string()
          .describe(
            "The repo's branch: the one the host last put it on (`checkout`/`branch` with `repo`), else its create-time box branch.",
          ),
        primary: z
          .boolean()
          .describe(
            '`true` on the primary repo, the one `branch` and `pr` describe; absent on the others.',
          )
          .optional(),
        pr: z
          .object({
            repo: z.string(),
            number: z.number(),
            url: z.string().optional(),
            state: z.enum(['open', 'ready', 'merged', 'closed']),
          })
          .describe(
            "This repo's pull request: a timeline PR of this repo (`repoKey`) on the box's id or this repo's branch. Absent: none known, or no `repoKey`.",
          )
          .optional(),
      }),
    )
    .describe(
      "The box's repos, one entry each, in recorded order. PRESENT ONLY on a box with two or more repos: a single-repo box has no `repos` (its `branch` and `pr` say it all). `branch` and `pr` stay the primary's.",
    )
    .optional(),
  agentStatus: z
    .record(
      z.string(),
      z.object({
        state: z.string().optional(),
        updatedAt: isoDate.describe("Time of the agent's last state report.").optional(),
        sessionTitle: z
          .string()
          .describe(
            "The current session's title: the transcript's (AI title, rename, session name, else the first prompt) once the hub has it, else the agent's pane title.",
          )
          .optional(),
        sessionId: z.string().describe('Opaque id of the session the agent is in now.').optional(),
        remoteControlUrl: z
          .string()
          .describe(
            "The link that takes this session over from another device (antigravity.google.com, a phone or the Antigravity app), when the agent runs with Remote Control (`agentbox antigravity --remote-control` / `antigravity.remoteControl`): `https://antigravity.google.com/r/<id>`. Read box-side from the agent's pane; absent until the agent printed it, and when Remote Control is off.",
          )
          .optional(),
        activity: z
          .string()
          .describe(
            'What the agent is working on: one line, at most 120 chars, redacted (an in-progress todo, else the last tool call or progress note).',
          )
          .optional(),
        usage: z
          .object({
            input: z.number(),
            output: z.number(),
            cacheRead: z.number(),
            cacheWrite: z.number(),
            reasoning: z.number().optional(),
            contextTokens: z.number().optional(),
            contextWindow: z.number().optional(),
            costUsd: z.number().optional(),
            updatedAt: isoDate,
          })
          .describe(
            "Token usage of the current session. costUsd only where the agent records a cost (opencode, pi); contextTokens is the last request's context size (not for pi), contextWindow the model's window when the agent records it.",
          )
          .optional(),
      }),
    )
    .describe(
      "Every agent reporting in this box, keyed by agent id. The source of truth; the named fields below are its projection over the three built-ins, kept for older clients. An agent outside those three appears only here. Each value is { state, updatedAt?, sessionTitle?, sessionId?, remoteControlUrl?, activity?, usage? }, where state is 'working | idle | waiting | end-plan | question | compacting | error | unknown'. sessionTitle, activity and usage are derived hub-side from the current session's shipped transcript and may lag by a ship interval; absent means no data, never zero.",
    )
    .optional(),
  claudeSessionTitle: z.string().optional(),
  codexSessionTitle: z.string().optional(),
  opencodeSessionTitle: z.string().optional(),
  claudeActivity: z
    .string()
    .describe('working | idle | waiting | end-plan | question | compacting | error | unknown')
    .optional(),
  codexActivity: z.string().optional(),
  opencodeActivity: z.string().optional(),
  shellCount: z
    .number()
    .describe('Live shell-session count (docker only); absent → the CLI renders "-".')
    .optional(),
  sandboxId: z
    .string()
    .describe(
      'Provider-native sandbox id (cloud boxes). Part of the non-secret adoption block a thin client rebuilds a drivable local record from — tokens are never serialized, a fresh adoption re-mints them.',
    )
    .optional(),
  originUrl: z
    .string()
    .nullable()
    .describe(
      "Box repo's origin remote URL. Lets project-scoped `ls` match a box to the cwd repo by identity when its projectRoot is a remote hub's path. Populated for any registered box, docker included.",
    )
    .optional(),
  originMachineId: z
    .string()
    .describe(
      'The machine the box was created from (its `~/.agentbox/machine-id`, the device id), from the registration. Host-reach copies go there first. Absent for a box built on the hub with no requesting computer, or registered before origins were recorded.',
    )
    .optional(),
  originMachineLabel: z.string().describe("That machine's hostname, display only.").optional(),
  publicHost: z
    .string()
    .describe('Public IP/host of the box VM (direct-SSH providers: hetzner/digitalocean).')
    .optional(),
  image: z.string().describe('Base image / snapshot ref the sandbox booted from.').optional(),
  webPort: z
    .number()
    .describe('In-box WebProxy port (cloud boxes bind a non-privileged port).')
    .optional(),
  previewUrls: z
    .record(z.string(), z.string())
    .describe('Token-authed preview URLs keyed by in-box port.')
    .optional(),
  lastAgent: z.string().describe('The agent the box was created for.').optional(),
  accounts: z
    .record(z.string(), z.string())
    .describe(
      'Named LLM account per agent, e.g. `{ "claude": "work" }` (`agentbox <agent> --account`). Chosen at create, changed by a switch (`POST /boxes/{id}/account`). Absent = every agent on its default login. Kinds are in `accountsInfo`.',
    )
    .optional(),
  accountSwitches: z
    .array(
      z.object({
        at: isoDate,
        agent: z.string(),
        from: z.string(),
        to: z.string(),
        how: z.enum(['env', 'file']),
        reason: z.enum(['manual', 'limit']),
      }),
    )
    .describe(
      "The box's account switches, newest last, at most 10. `how`: `env` (the agent restarted with the token) or `file` (the login was written into the box's own credential file). `reason`: `manual` or `limit` (`accounts.onLimit`).",
    )
    .optional(),
  mcpServers: z
    .array(boxMcpServerSchema)
    .describe(
      'The library MCP servers resolved for the box at create (or its last MCP sync), with their placement. Absent on a box created before MCP servers, or when the library holds none for it.',
    )
    .optional(),
  subscriptions: z
    .record(z.string(), z.string())
    .describe(
      'The subscription each of the box\'s agents runs on, `<agent>/<account>` (e.g. `{ "claude": "claude/work", "openclaw": "codex/default" }`; an agent on a borrowed login counts under its lender). Derived from `accounts` and the borrowed logins. `none` when the box\'s account was deleted from the hub (a removed member\'s): the box has no subscription until it is reassigned or switched.',
    )
    .optional(),
  accountsInfo: z
    .array(
      z.object({
        agent: z.string(),
        account: z.string(),
        kind: z.enum(['login', 'setup-token', 'api-key']).optional(),
      }),
    )
    .describe(
      "The kind of each entry of `accounts`, from the hub machine's account store. An account the store does not have keeps only its id.",
    )
    .optional(),
  llmProxy: z
    .object({ mode: z.enum(['forward']), upstream: z.string() })
    .describe(
      "The hub egress proxy this box's agents use (`--llm-proxy forward` / `llm.proxy`, fixed at create): each agent's model hosts leave through the hub's CONNECT proxy at `upstream` (`host:port` as the box dials it). Absent = LLM traffic goes direct.",
    )
    .optional(),
  skipPermissions: z
    .record(z.string(), z.boolean())
    .describe(
      "Per agent id: whether the agent was launched at create with its skip-permissions flag (`--dangerously-skip-permissions` / `<agent>.dangerouslySkipPermissions`). Every relaunch (start, unpause, the hub's agent restart) follows it rather than the config default. Absent for an agent = the config decides.",
    )
    .optional(),
  remoteControl: z
    .record(z.string(), z.boolean())
    .describe(
      "Per agent id: `true` when the agent was launched at create with its Remote Control flag (antigravity's `--remote-control` / `antigravity.remoteControl`). Every relaunch adds the flag again; `--no-remote-control` on the relaunch turns it off for that launch. Absent for an agent = the setting decides.",
    )
    .optional(),
  persistent: z
    .boolean()
    .describe(
      "Always-on box (`--persistent` / `box.persistent`, resolved at create time): never auto-paused, never idle-lapsed, skipped by prune, and started again by the relay's boot reconcile after a host reboot. `agentbox destroy -y` refuses one without `--force`; POST /boxes/{id}/destroy has no such guard, so a client that offers destroy should confirm on this field. Absent/false = an ordinary expendable box.",
    )
    .optional(),
  topology: z
    .string()
    .describe("Sync federation shape ('cloud' | 'control-plane'); absent for docker.")
    .optional(),
  tasks: z
    .record(z.string(), z.any())
    .describe(
      "The box's workspace tasks, counted by status, and the one it is on. Absent when it has none.",
    )
    .optional(),
  agents: z
    .array(z.string())
    .describe('Every agent the box was built with or given since.')
    .optional(),
  borrowedCredentials: z
    .array(z.string())
    .describe("Other agents' logins seeded as this box's model auth.")
    .optional(),
  sandboxClass: z.string().describe('Daytona sandbox class.').optional(),
});

export const createRepoSchema = z.object({
  url: z
    .string()
    .max(2048)
    .describe(
      'Credential-free git URL. A local path, `file:` or a URL with a password is refused.',
    ),
  path: z
    .string()
    .max(100)
    .describe(
      'Its folder under `/workspace`: one segment, no leading dot. Default: the repo name (from the project when it lists the repo).',
    )
    .optional(),
  base: z
    .string()
    .max(255)
    .describe(
      "Branch or tag the box's `agentbox/<box>` branch forks from in this repo. Default: its HEAD.",
    )
    .optional(),
  primary: z
    .boolean()
    .describe(
      "The box's primary repo (`Box.branch`, `originUrl`). At most one; default: the project's primary, else the first.",
    )
    .optional(),
});

export const createBoxSchema = z.object({
  projectId: z
    .string()
    .describe(
      'Project to build from. Exactly one of projectId / repoUrl / repos, except that `repos` may narrow a multi-repo projectId. A projectId whose folder is absent on this machine (the normal case on a control box) routes to the control-plane clone queue; a multi-repo project (`mr-…`) clones each of its repos and writes its stored agentbox.yaml.',
    )
    .optional(),
  repoUrl: z
    .string()
    .describe(
      "Repo origin to clone from, when the project has no folder on the hub's machine. Exactly one of projectId / repoUrl / repos. A client whose origin uses an `~/.ssh/config` host alias sends the alias-expanded URL here (`git@github.com:org/repo`), never the alias: the hub cannot resolve it.",
    )
    .optional(),
  repos: z
    .array(createRepoSchema)
    .min(1)
    .max(32)
    .describe(
      "Several repos, each cloned into `/workspace/<path>` (no repo at `/workspace`). Alone: a one-off set with no multi-repo project (the box groups under its primary repo). With a multi-repo `projectId`: a subset of that project's repos (matched by URL, any spelling); the box stays in the project and gets its stored agentbox.yaml. Every URL gets the same checks as `repoUrl`. Not with `repoUrl`, nor with a repo project's id.",
    )
    .optional(),
  config: z
    .string()
    .max(PROJECT_CONFIG_MAX_BYTES)
    .describe(
      "The box's top `agentbox.yaml` (raw YAML, at most 64 KiB), with `repos` only: a PC creating from its folder of clones sends the folder's own file, which wins over a multi-repo project's stored one for this box. Checked like a stored file (`PUT /projects/{id}/config`). The worker writes it to `/workspace/agentbox.yaml` after the clones.",
    )
    .optional(),
  repoUrlAsWritten: z
    .string()
    .max(1024)
    .describe(
      'With repoUrl only: the origin exactly as the client checkout spells it, when `repoUrl` is its ssh-alias expansion (`git@github-work:org/repo`). The hub never resolves it. A failed clone names the alias and the `--local` workaround, since the alias usually selects a key the hub does not have.',
    )
    .optional(),
  projectSubdir: z
    .string()
    .max(512)
    .describe(
      "With repoUrl only: the project's folder inside the repo (`packages/api`), when the client's project root is not the repo's top level. Part of the box's checkpoint key, so two projects of one repo keep separate checkpoints. Relative, no `..`.",
    )
    .optional(),
  agent: z
    .string()
    .describe(
      'Canonical agent id, or "none" for a plain box with no agent. Open-ended: the built-ins are claude | codex | opencode | pi | openclaw, plus anything registered by `agentbox agent add` — GET /agents is the live list this route validates against.',
    )
    .meta({ examples: ['claude'] }),
  agentArgs: z.array(z.string()).describe("Extra argv passed to the agent's launcher.").optional(),
  startAgent: z
    .boolean()
    .describe('Start the agent session after the box is built (default true).')
    .optional(),
  foreground: z
    .boolean()
    .describe(
      "An interactive create — the hub runs it in the ungated foreground lane so it doesn't queue behind background jobs.",
    )
    .optional(),
  managerId: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .describe(
      'The manager session this create came from (`POST /managers/detect` returns it). The job is attached to it, so the box reports that `managerId`.',
    )
    .optional(),
  tasks: z
    .object({
      workspaceId: z.string().min(1),
      ids: z
        .array(z.string().regex(/^T-\d+$/))
        .min(1)
        .max(100),
    })
    .describe(
      "The workspace tasks this box is created for (`agentbox create --tasks`). Each must exist (404) and, on a hub with users, be on the box owner's list (409 otherwise, before anything is enqueued). The author of the first task who is not the caller is recorded as the box's `triggeredBy`. The client still assigns the tasks to the job afterwards.",
    )
    .optional(),
  ownerUserId: z
    .string()
    .min(1)
    .max(128)
    .describe(
      "The member the box is for, on a hub with users: it runs in that person's context. Default: the caller (with `managerId`, the manager's owner). A user who is not a member of the caller's organization is refused. Who asked is recorded as `createdBy` from the caller, never from the body.",
    )
    .optional(),
  ownerEmail: z
    .string()
    .min(3)
    .max(320)
    .describe(
      "The same member as `ownerUserId`, named by email (any case), as `agentbox <agent> --owner a@example.com` sends it. Give one of the two. An email that is no member of the caller's organization is refused (400).",
    )
    .optional(),
  opts: z
    .looseObject({
      snapshot: z
        .string()
        .describe(
          "The checkpoint to start from: the client's `--snapshot`, else its project's configured default. On a control box it is looked up among the checkpoints of the repo (+ projectSubdir). Absent: the hub's own default for the repo and provider, else the base image.",
        )
        .optional(),
      snapshotSource: z
        .enum(['flag', 'default'])
        .describe(
          '`flag`: snapshot was asked for explicitly, so one the hub does not have fails the create before anything is provisioned. `default` (and absent, what older clients send): a missing snapshot starts from the base image with a warning on the job.',
        )
        .optional(),
      persistent: z
        .boolean()
        .describe(
          "Always-on box: never auto-paused, never idle-lapsed, skipped by prune, restarted after a host reboot. OMIT for no opinion — a service agent then defaults to `true` and everything else to the hub's `box.persistent`. `true` on e2b/vercel is refused with `conflict`.",
        )
        .optional(),
      promptAnswers: z
        .array(z.object({ id: z.string(), value: z.string(), cancelled: z.boolean().optional() }))
        .describe(
          'Answers to the questions POST /projects/{id}/create-preflight returned. Each `id` is matched against the question the create actually asks, so a stale answer is ignored rather than applied. Omitting an answer to a `required` prompt fails the create.',
        )
        .optional(),
      carryYes: z
        .boolean()
        .describe(
          "Approve the project's `carry:` block without asking — the API twin of `--carry-yes`. Use it instead of `promptAnswers` when the decision is already made (a scripted create, a clone): the create then needs no terminal. Per-run, so it leaves no standing approval behind.",
        )
        .optional(),
      carrySkip: z
        .boolean()
        .describe(
          "Decline the project's `carry:` block without asking — the API twin of `--carry skip`. A decline has to be sayable rather than merely absent: an omitted answer to the `required` carry prompt fails the create, so without this a scripted skip could not get through. Leaves any standing approval intact.",
        )
        .optional(),
      borrowCredentials: z
        .array(z.string())
        .describe(
          "Other agents' host logins to seed as this box's model auth (`--model-auth`; service agents). Normally decided by the `model-auth` prompt instead.",
        )
        .optional(),
      accounts: z
        .record(z.string(), z.string())
        .describe(
          'Named LLM account per agent (`{ "claude": "work" }`), the API twin of `--account`. Resolved against THIS hub machine\'s account store; an agent left out uses its `<agent>.account` config, else its default login. A borrowed model-auth lender\'s account must be a login.',
        )
        .optional(),
      gitIdentity: z
        .object({ name: z.string().max(256), email: z.string().max(256) })
        .describe(
          "The committer identity the box gets (`user.name` / `user.email`), normally the requesting project's effective `git config` (the CLI fills it on every hub-routed create). Both strings, non-empty, at most 256 characters, no newlines or control characters. Absent = this hub's default (GET /settings/git-identity), then the hub machine's own git config, then a generic agentbox identity. Docker boxes keep a bind-mounted `~/.gitconfig` identity when the building machine has one.",
        )
        .optional(),
      llmProxy: z
        .enum(['off', 'forward'])
        .describe(
          "The API twin of `--llm-proxy`: route the box's LLM traffic through this hub's egress proxy. Absent = the project's / hub's `llm.proxy`. The upstream is this hub's own (`host.docker.internal:<llm.proxyPort>` for docker, `llm.proxyUrl` otherwise); a cloud create without `llm.proxyUrl` is refused.",
        )
        .optional(),
      size: z
        .string()
        .describe(
          "The API twin of `--size`: a literal size for THIS provider (a key of GET /providers `sizes`, or of the chosen region's `regions[].sizes`, or a custom value where `sizeHint` exists). Absent = the project's configured size, else the provider default, which on hetzner follows the location (cx23 in the EU, cpx21 in ash/hil, cpx22 in sin).",
        )
        .optional(),
      location: z
        .string()
        .describe(
          'The API twin of `--location`: a literal location for THIS provider (a key of GET /providers `regions`, or a custom value where `regionHint` exists). Absent = the configured or provider-default placement.',
        )
        .optional(),
      locationPinned: z
        .boolean()
        .describe(
          'With `location`: the user chose it, so the box goes there or the create fails. Hetzner otherwise fails over to another location in the same network zone when one has no capacity. Ignored without `location`. On the control-plane route it travels as `providerOptions.locationPinned`.',
        )
        .optional(),
    })
    .describe(
      "Box-shaping knobs the caller already resolved (image, snapshot, limits, size/location, carry, credential-sync, ...), so a hub-routed create builds the same box an inline one would. Absent keys fall back to the hub's own config. `mcp` (`{include?, exclude?, none?}`, the `--mcp` / `--skip-mcp` / `--no-mcp` flags) picks the library MCP servers on top of the box's bindings, as `skills` does for skills.",
    )
    .optional(),
  provider: z
    .string()
    .describe(
      'Sandbox provider: docker (default), daytona, hetzner, vercel, e2b, digitalocean, remote-docker, vz (a Linux VM on the hub Mac), vz-macos (a macOS VM on the hub Mac), vz-omarchy (an Omarchy desktop VM on the hub Mac, preview), a registered plugin provider, or a `docker:<host>` spec.',
    )
    .meta({
      default: 'docker',
      examples: [
        'docker',
        'daytona',
        'hetzner',
        'vercel',
        'e2b',
        'digitalocean',
        'remote-docker',
        'vz',
        'vz-macos',
        'vz-omarchy',
      ],
    })
    .optional(),
  name: z.string().optional(),
  prompt: z.string().optional(),
  fromBranch: z
    .string()
    .describe(
      "Base ref the box's per-box branch forks from (branch / tag / SHA); default the project's HEAD",
    )
    .optional(),
  setupWizard: z
    .boolean()
    .describe(
      'Seed the agent\'s first turn to generate agentbox.yaml (for projects with none). Inert for agent "none".',
    )
    .optional(),
  repoKey: z
    .string()
    .max(1024)
    .describe(
      'With repoUrl only: the repo key (`host/path`) the sender computed with its own ssh aliases expanded.',
    )
    .optional(),
  requester: z
    .object({ machineId: z.string(), label: z.string().optional(), folder: z.string().optional() })
    .describe(
      'With repoUrl only: the computer the box is built for. A device token overrides machineId with the verified device.',
    )
    .optional(),
});

export const gitInfoSchema = z.object({
  ok: z.boolean(),
  branch: z.string().optional(),
  dirty: z.boolean().optional(),
  ahead: z.number().optional(),
  behind: z.number().optional(),
  error: z.string().optional(),
});

export const gitOpBodySchema = z
  .object({
    branch: z
      .string()
      .describe(
        'checkout: branch to switch to. pull: switch to it first (on a box with several repos and no `repo`, only the repos that have it switch and pull; the others are named in the output).',
      )
      .optional(),
    name: z
      .string()
      .describe('branch: new branch name (agentbox/ prefix added when missing)')
      .optional(),
    from: z.string().describe("branch: base ref to fork from (default: box's HEAD)").optional(),
    remote: z.string().describe('push/pull: remote name (default: origin)').optional(),
    force: z
      .boolean()
      .describe('push: force the remote push; push-host: overwrite the destination branch')
      .optional(),
    ffOnly: z.boolean().describe('pull: pass --ff-only to the merge').optional(),
    repo: z
      .string()
      .describe(
        "Every op: one repo of a box with several, by its folder under /workspace (`web`), its origin's repo name when unique (`web`, `acme/web`), or `.` for the primary. Without it, a box with several repos gets the defaults: push / push-host / pull / branch act on every repo (push only on repos with commits their remote lacks), checkout is refused (400). A box with one repo behaves exactly as without it; an unknown name is a 400.",
      )
      .optional(),
    as: z
      .string()
      .describe("push-host: destination branch name in the host repo (default: the box's branch)")
      .optional(),
    args: z
      .array(z.string())
      .describe('checkout/pull/push/push-host: extra flags forwarded to git')
      .optional(),
  })
  .describe(
    'Union of git-op fields; only those for the chosen {op} are read (extras are ignored).',
  );

export const gitOpResultSchema = z.object({
  ok: z.literal(true),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
});

export const servicesSchema = z.object({
  source: z.enum(['live', 'persisted', 'unavailable']),
  services: z.array(
    z.object({
      name: z.string(),
      state: z.string(),
      pid: z.number().nullable().optional(),
      restarts: z.number().optional(),
      lastExitCode: z.number().nullable().optional(),
      blockedOn: z.array(z.string()).optional(),
      command: z.string().optional(),
      probed: z.boolean().optional(),
    }),
  ),
  tasks: z.array(z.object({ name: z.string(), state: z.string() })),
  ports: z.array(z.object({ port: z.number(), service: z.string().nullable().optional() })),
  error: z.string().optional(),
});

export const agentStateSchema = z
  .object({
    agents: z
      .record(z.string(), z.any())
      .describe('Raw per-agent status payloads, keyed by agent id (opaque here).')
      .optional(),
    claude: z
      .record(z.string(), z.any())
      .nullable()
      .describe("Claude's body, repeated from `agents` (opaque here)."),
  })
  .describe(
    "The box's in-box agent status snapshot. `agents` holds every reporting agent keyed by id (each the raw ctl status payload: activity, plan/question, session title) and is the source of truth. `claude` repeats that agent's body for clients older than `agents`; null when claude has no snapshot, which includes a box running a different agent.",
  );

export const checkpointCreateResultSchema = z.object({
  ok: z.literal(true),
  name: z.string(),
  kind: z
    .string()
    .describe("docker manifest type ('layered' | 'merged') or 'snapshot' for a cloud backend."),
  ref: z.string().describe('The image tag / snapshot id created.'),
  provider: z.string(),
  dir: z.string().describe('Snapshot dir (cloud backends).').optional(),
  setDefaultKey: z
    .string()
    .describe('The config key written when setDefault was requested.')
    .optional(),
  defaultStore: z
    .enum(['hub'])
    .describe(
      "`hub` when setDefault was stored as this hub's default for the box's repo (a box its worker built) instead of in a project config.",
    )
    .optional(),
  repo: z
    .string()
    .describe("The repo (`host/path`) a worker-built box's checkpoint is filed under.")
    .optional(),
  subdir: z.string().describe("With repo: the project's folder in it.").optional(),
});

export const jobSchema = z.object({
  id: z.string(),
  status: z.enum(['queued', 'running', 'done', 'failed', 'cancelled']),
  boxId: z.string().optional(),
  error: z
    .string()
    .describe("A failed job's reason — so a create reports the failure, not a silent 'done'.")
    .optional(),
  warnings: z
    .array(z.string())
    .describe(
      'What a control-plane create did differently from what was asked (a default checkpoint this hub does not have, so the box started from the base image).',
    )
    .optional(),
  provider: z.string().optional(),
  name: z.string().optional(),
  agent: z.string().optional(),
  createdAt: z.string().optional(),
  login: z
    .object({
      required: z.boolean().optional(),
      phase: z.string().optional(),
      url: z.string().optional(),
      error: z.string().optional(),
      lastError: z.string().optional(),
    })
    .describe(
      'Present when the create is awaiting a Claude re-login (see POST /jobs/{id}/login-code).',
    )
    .optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  steps: z
    .array(
      z.object({
        step: z.enum(LIFECYCLE_STEP_NAMES),
        ms: z.int(),
        ok: z.boolean(),
      }),
    )
    .describe("Per-step timings, in order; a failed create ends with its failing step's ok false.")
    .optional(),
  errorCategory: z
    .enum(LIFECYCLE_ERROR_CATEGORY_NAMES)
    .describe("A failed job's error category, beside the free-text error.")
    .optional(),
  ...ownerFields,
  ...triggeredByField,
});

export const jobListItemSchema = z
  .object({
    id: z.string(),
    status: z.enum(['queued', 'running', 'done', 'failed', 'cancelled']),
    boxId: z.string().optional(),
    error: z.string().optional(),
    provider: z.string().optional(),
    name: z.string().optional(),
    agent: z.string().optional(),
    createdAt: z.string().optional(),
    startedAt: z.string().optional(),
    finishedAt: z.string().optional(),
    steps: z
      .array(
        z.object({
          step: z.enum(LIFECYCLE_STEP_NAMES),
          ms: z.int(),
          ok: z.boolean(),
        }),
      )
      .describe(
        "Per-step timings, in order; a failed create ends with its failing step's ok false.",
      )
      .optional(),
    errorCategory: z
      .enum(LIFECYCLE_ERROR_CATEGORY_NAMES)
      .describe("A failed job's error category, beside the free-text error.")
      .optional(),
    warnings: z.array(z.string()).optional(),
    ...ownerFields,
    ...triggeredByField,
  })
  .describe('One row of GET /jobs — the Job shape without the streamable log path.');

export const assignJobSchema = z
  .object({
    jobId: z.string(),
    boxId: z.string(),
    status: z.enum(['running', 'done', 'failed']),
    from: userRefSchema.describe('The previous owner.').optional(),
    to: userRefSchema.describe('The new owner.'),
    by: userRefSchema.describe('Who reassigned it (absent for an operator key).').optional(),
    startedAt: isoDate,
    finishedAt: isoDate.optional(),
    error: z.string().describe("A failed step's reason.").optional(),
    incomplete: z
      .boolean()
      .describe(
        'On a failed reassign: whether the box is left half-moved (`assignIncomplete` on the box), refusing attach until a reassign finishes. False when nothing changed.',
      )
      .optional(),
    steps: z.array(
      z.object({
        name: z
          .string()
          .describe(
            '`owner`, `activity`, `notify`, `detach`; later releases add more (login, git identity, skills).',
          ),
        ok: z.boolean(),
        ms: z.int(),
        note: z.string().describe('What the step did, or why it did nothing.').optional(),
      }),
    ),
  })
  .describe('A reassign of a box: a job of steps.');

export const boxesContract = {
  list: hubContract
    .route({
      method: 'GET',
      path: '/boxes',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: 'List or resolve boxes',
      description:
        'Lists every box (normalized view). ?live=1 refreshes each cloud box state with an SDK probe (opt-in, slower; host topology only). ?ref=<id|name|index> instead resolves a single box server-side (findBox semantics: exact id, unique id prefix, name, displayName, sandbox id); pass ?project=<host-path> for numeric project-index refs. The ref response is the match set in { boxes }: 0 (none), 1 (unique), or >1 (ambiguous prefix).',
      successDescription: 'Boxes',
    })
    .errors(apiErrors('unauthorized'))
    .input(
      asReturned(
        z.object({
          query: z
            .object({
              live: z.enum(['1']).optional(),
              ref: z.string().optional(),
              project: z.string().optional(),
            })
            .optional(),
        }),
      ),
    )
    .output(asReturned(z.object({ boxes: z.array(boxSchema) }))),
  create: hubContract
    .route({
      method: 'POST',
      path: '/boxes',
      successStatus: 202,
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: 'Create a box',
      description:
        'Async — returns a job id. agent "none" just creates the box without starting an agent (prompt ignored). provider defaults to docker; a cloud provider must be configured on the host (see GET /providers). A SERVICE agent (one whose GET /agents row reports `surface: "service"`, e.g. openclaw) creates a PERSISTENT box by default — it hosts a daemon, so an autopause would be an outage; pass `opts.persistent: false` for an expendable one. A persistent create on e2b/vercel is refused with `conflict` rather than silently downgraded. A service-agent box has no session to attach to: the build ends at a running daemon.',
      successDescription: 'Accepted — build job enqueued',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(asReturned(z.object({ body: createBoxSchema })))
    .output(asReturned(z.object({ jobId: z.string() }))),
  get: hubContract
    .route({
      method: 'GET',
      path: '/boxes/{id}',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: 'Get one box',
      successDescription: 'Box',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .input(
      asReturned(z.object({ params: z.object({ id: z.string() }) }), {
        check: z.object({ params: z.object({ id: z.string() }) }),
      }),
    )
    .output(asReturned(boxSchema)),
  action: hubContract
    .route({
      method: 'POST',
      path: '/boxes/{id}/{action}',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: 'Run a lifecycle action',
      description:
        'One of start | pause | resume | stop | destroy | screen. start brings a stopped box back up (resumes if paused, no-op if already running); it does not restart the agent session — that happens on the next attach. screen is the open-VNC prep step: it points the in-box browser at the box’s web app so the VNC desktop shows the app instead of a blank X screen — call it right before opening the viewer. It does not return a URL; get that from GET /boxes/{id}/vnc.',
      successDescription: 'Done',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      asReturned(
        z.object({
          params: z.object({
            id: z.string(),
            action: z.enum(['start', 'pause', 'resume', 'stop', 'destroy', 'screen']),
          }),
        }),
        { check: z.object({ params: z.object({ id: z.string(), action: z.string() }) }) },
      ),
    )
    .output(asReturned(z.object({ ok: z.literal(true) }))),
  git: {
    status: hubContract
      .route({
        method: 'GET',
        path: '/boxes/{id}/git',
        inputStructure: 'detailed',
        tags: ['Box git'],
        summary: "Get the box's live git summary",
        description:
          "The worktree's current branch, dirty, ahead/behind: the primary repo's, or with `?repo=` that repo's (named as in the git op body).",
        successDescription: 'Git info',
      })
      .errors(apiErrors('unauthorized', 'not_found', 'backend_unavailable'))
      .input(
        asReturned(
          z.object({
            params: z.object({ id: z.string() }),
            query: z
              .object({ repo: z.string().describe('One repo of a box with several.').optional() })
              .optional(),
          }),
          { check: z.object({ params: z.object({ id: z.string() }) }) },
        ),
      )
      .output(asReturned(gitInfoSchema)),
    run: hubContract
      .route({
        method: 'POST',
        path: '/boxes/{id}/git/{op}',
        inputStructure: 'detailed',
        tags: ['Box git'],
        summary: 'Run a git op on the box branch',
        description:
          'checkout {branch}; branch {name, from?} (create+switch a new agentbox/* branch); pull {remote?, ffOnly?, branch?}; push {remote?, force?}; push-host {as?, force?} (land in the host repo only, publishes nothing). Every op takes `repo` on a box with several repos; without it the output of an op that ran on several repos is one block per repo (`==> web (/workspace/web) <==`), all on stdout.',
        successDescription: 'Done (git stdout/stderr)',
      })
      .errors(
        apiErrors(
          'invalid_request',
          'unauthorized',
          'not_found',
          'conflict',
          'backend_unavailable',
        ),
      )
      .input(
        asReturned(
          z.object({
            params: z.object({
              id: z.string(),
              op: z.enum(['checkout', 'branch', 'pull', 'push', 'push-host']),
            }),
            body: gitOpBodySchema.optional(),
          }),
          { check: z.object({ params: z.object({ id: z.string(), op: z.string() }) }) },
        ),
      )
      .output(asReturned(gitOpResultSchema)),
  },
  branches: hubContract
    .route({
      method: 'GET',
      path: '/boxes/{id}/branches',
      inputStructure: 'detailed',
      tags: ['Box git'],
      summary: "List the box project's branches",
      description:
        "Local + remote branches and the current HEAD, for the box git-panel branch picker. With `?repo=` (a box with several repos), that repo's branches, read in the box.",
      successDescription: 'Branches',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          query: z
            .object({ repo: z.string().describe('One repo of a box with several.').optional() })
            .optional(),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(asReturned(branchListSchema)),
  services: {
    list: hubContract
      .route({
        method: 'GET',
        path: '/boxes/{id}/services',
        inputStructure: 'detailed',
        tags: ['Box services'],
        summary: "Get the box's service/task/port status",
        description:
          "From the box's agentbox.yaml — live, or the persisted snapshot when the box isn't running.",
        successDescription: 'Services',
      })
      .errors(apiErrors('unauthorized', 'backend_unavailable'))
      .input(
        asReturned(z.object({ params: z.object({ id: z.string() }) }), {
          check: z.object({ params: z.object({ id: z.string() }) }),
        }),
      )
      .output(asReturned(servicesSchema)),
    restart: hubContract
      .route({
        method: 'POST',
        path: '/boxes/{id}/services/restart',
        inputStructure: 'detailed',
        tags: ['Box services'],
        summary: 'Restart services',
        description: 'Restart one service (body {name}) or every service (empty body).',
        successDescription: 'Restarted',
      })
      .errors(
        apiErrors(
          'invalid_request',
          'unauthorized',
          'not_found',
          'conflict',
          'backend_unavailable',
        ),
      )
      .input(
        asReturned(
          z.object({
            params: z.object({ id: z.string() }),
            body: z.object({ name: z.string().optional() }).optional(),
          }),
          { check: z.object({ params: z.object({ id: z.string() }) }) },
        ),
      )
      .output(asReturned(z.object({ ok: z.literal(true) }))),
  },
  vnc: hubContract
    .route({
      method: 'GET',
      path: '/boxes/{id}/vnc',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: "Mint the box's noVNC viewer URL",
      description:
        "A ready-to-open noVNC URL (autoconnect, password in the query). Cloud boxes get a freshly SIGNED preview URL on port 6080 that expires — which is why the Box payload's `vncUrl` is null for daytona/vercel/e2b and this must be called at click time. Docker/hetzner boxes return their stable Portless/OrbStack/loopback URL. Read-only: refused with 409 when the box is not running, has VNC disabled, or has no recorded password. Pair with POST /boxes/{id}/screen to point the in-box browser at the web app first.",
      successDescription: 'Viewer URL',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          query: z
            .object({
              ttl: z
                .int()
                .min(1)
                .max(86_400)
                .describe('Cloud only: signed-URL lifetime in seconds (provider default 3600).')
                .optional(),
              loopback: z
                .enum(['1'])
                .describe('Docker only: prefer the 127.0.0.1 host-port URL over OrbStack/Portless.')
                .optional(),
            })
            .optional(),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(asReturned(z.object({ url: z.string(), ttl: z.int().optional() }))),
  display: hubContract
    .route({
      method: 'POST',
      path: '/boxes/{id}/display',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: "Open or close the box's native window on the hub's Mac",
      description:
        "`show` opens the VM's window on the Mac that runs this hub (keyboard captured; a second `show` brings it to the front), `hide` closes it. The VM keeps running either way. Only boxes whose payload carries `nativeScreen` (vz-macos, vz-omarchy): any other box, and a box that is not running, is refused with 409. The window is local to the hub's Mac; to see the screen from another device use the web VNC (`GET /boxes/{id}/vnc`).",
      successDescription: 'Whether the window is open now',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          body: z.object({ action: z.enum(['show', 'hide']) }),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(
      asReturned(
        z.object({
          windowOpen: z.boolean(),
          opened: z
            .boolean()
            .describe('`show` opened a new window (false: the open one came to the front).')
            .optional(),
        }),
      ),
    ),
  web: hubContract
    .route({
      method: 'GET',
      path: '/boxes/{id}/web',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: "Resolve a box's web URL at click time, with a sign-in link when one applies",
      description:
        "The live web URL for the box, plus — for a SERVICE agent (openclaw) — a link that opens the agent's own UI already signed in. Call this before opening a box's web UI instead of using the Box payload's `webUrl`: that field is a recorded value, and where the URL is an SSH forward (hetzner/DO) the live port differs once the session has been re-established — the same class of reason `vncUrl` is null for signed-URL clouds. `signInUrl` is `<url>/#token=…` (the daemon generates its token inside the box and its UI reads it from the URL FRAGMENT), and null when the agent declares no such field or has not written one yet. `signInPending` tells those two apart: true means this box's daemon HAS a token and could not give one (still starting, or still onboarding), so `url` opens its sign-in prompt at best and a dead port at worst — say \"not ready yet\" and offer to wait rather than opening it. False means `url` is the complete answer. Read-only: refused with 409 when the box is not running.",
      successDescription: 'Web URL, and the sign-in link when there is one',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'backend_unavailable'))
    .input(
      asReturned(z.object({ params: z.object({ id: z.string() }) }), {
        check: z.object({ params: z.object({ id: z.string() }) }),
      }),
    )
    .output(
      asReturned(
        z.object({ url: z.string(), signInUrl: z.string().nullable(), signInPending: z.boolean() }),
      ),
    ),
  rename: hubContract
    .route({
      method: 'POST',
      path: '/boxes/{id}/rename',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: "Set or clear a box's display label",
      description:
        'Cosmetic only — the container, branch and URLs are untouched. Pass an empty string to clear the label. Backs `agentbox status <box> --set-name/--clear-name`.',
      successDescription: 'Renamed',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          body: z.object({
            displayName: boxDisplayNameInput.check(
              describeMini('New label (max 60 chars); empty string clears it.'),
            ),
          }),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(asReturned(z.object({ ok: z.literal(true) }))),
  loginRefused: hubContract
    .route({
      method: 'POST',
      path: '/boxes/{id}/login-refused',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: "Report that a box's agent refused its login",
      description:
        "Records the refusal as evidence on the account the box runs `agent` on, so `agentbox credentials ls` and Settings > Subscriptions mark it revoked until it is renewed or a box gets a reply on it. Sent by the create worker when the agent's first screen says its login expired, which happens before any transcript line exists.",
      successDescription: 'Recorded, or nothing to record (`recorded: false`)',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          body: z.object({
            agent: z.string().describe('The agent whose login was refused (`claude`).'),
          }),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(asReturned(z.object({ recorded: z.boolean() }))),
  assign: hubContract
    .route({
      method: 'POST',
      path: '/boxes/{id}/assign',
      inputStructure: 'detailed',
      successStatus: 202,
      tags: ['Boxes'],
      summary: 'Reassign a box to a member',
      description:
        "Makes the box `userId`'s (default: you), so it runs in that person's context and only they attach. Any member of the box's organization may reassign any box; it is logged (`box.assigned` in GET /activity). Runs as a job of steps: change the owner, record it, tell clients, then detach every terminal attached to the box (a box that is not running has none). Follow it with GET /boxes/{id}/assign. Attach is refused until every step has finished. Assigning a box to its current owner does nothing.",
      successDescription: 'The reassign started',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'forbidden',
        'not_found',
        'conflict',
        'reassigning',
        'backend_unavailable',
      ),
    )
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          body: z
            .object({
              userId: z
                .string()
                .min(1)
                .max(128)
                .describe('The member who gets the box. Default: the caller.')
                .optional(),
            })
            .optional(),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(asReturned(assignJobSchema)),
  assignStatus: hubContract
    .route({
      method: 'GET',
      path: '/boxes/{id}/assign',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: "The box's latest reassign",
      description:
        'The last reassign of the box this hub ran since it started, with each step. `404` when there was none.',
      successDescription: 'The reassign',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'backend_unavailable'))
    .input(z.object({ params: z.object({ id: z.string() }) }))
    .output(asReturned(assignJobSchema)),
  attach: hubContract
    .route({
      method: 'POST',
      path: '/boxes/{id}/attach',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: 'May I attach to this box?',
      description:
        "Asked by `agentbox attach`, `shell` and `open` before they open a terminal. Only the box's owner attaches (a box with no owner: anyone). `403 not_box_owner` names the owner in `details.owner`; reassign the box first. `409 reassigning` while a reassign is moving it. A box that still holds a removed person's login is started first, which deletes it (`409 conflict` when it cannot be). Members share the hub's keys, so this keeps two people out of one session; it is not a security boundary.",
      successDescription: 'Yes',
    })
    .errors(
      apiErrors(
        'unauthorized',
        'not_found',
        'not_box_owner',
        'reassigning',
        'conflict',
        'backend_unavailable',
      ),
    )
    .input(z.object({ params: z.object({ id: z.string() }) }))
    .output(z.object({ ok: z.literal(true) })),
  account: hubContract
    .route({
      method: 'POST',
      path: '/boxes/{id}/account',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: "Switch the box's agent to another LLM account",
      description:
        "A setup token or API key: the box record moves and the agent's session restarts with that token set and the other auth var cleared, resuming its conversation (every provider; a cloud box gets its agent env file rewritten first). The stored token's shape is checked first. A login (every provider): the account's stored login is written into the box's own credential file and nothing is rebuilt. Claude reads that file before every request, so it keeps running; leaving a setup token or API key, or an agent without that behaviour, restarts the agent. A docker box takes a login in any state but must have been created with its own credential file (409 otherwise); a cloud box must be running (409). A box that is not running is recorded only and takes the account at its next start. Backs `agentbox credentials switch`.",
      successDescription: 'What the switch did',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'not_found',
        'conflict',
        'internal',
        'backend_unavailable',
      ),
    )
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          body: z.object({
            account: z
              .string()
              .describe('The target account id (`default` for the default login).'),
            agent: z.string().describe("Default: the box's agent.").optional(),
          }),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(
      asReturned(
        z.object({
          boxId: z.string(),
          agent: z.string(),
          from: z.string(),
          to: z.string(),
          how: z.enum(['env', 'file']),
          restarted: z
            .boolean()
            .describe(
              'Whether the agent was restarted. False with `how: file`: the login is already in effect. False with `how: env`: the box was not running and the account applies at its next start.',
            ),
        }),
      ),
    ),
  perf: hubContract
    .route({
      method: 'GET',
      path: '/boxes/{id}/perf',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: "Get the box's per-minute resource buckets",
      description:
        "The in-box sampler's resource history (benchmark Phase 2): one bucket per UTC minute, oldest first, folded from the `resources` sample ctl adds to every `box-status` (about every 15 s). Rates and gauges come as `{min, avg, max}` over the minute, counters (`cpuMs`, `thr`, `thrMs`, `disk`) as sums, and `tasks`/`agent` count the samples per state, so a reader can keep only minutes where the box was idle (`tasks.idle == n`) and compare like with like. `busy`/`steal`/`iow` are `/proc/stat` percentages of every visible CPU (a container sees the host's); `use` is the box's own cgroup CPU as % of one CPU, the `docker stats` scale. `cpus` is the cgroup quota when set (`cpuSrc: quota`), else nproc. `disk.dev` is the workspace device, or null when it could not be mapped and the numbers are whole-disk totals. `scores` is every work score the box reported (sha256 over 256 MiB, single thread, score = 256000 / ms), whatever the window. Buckets are kept for `perf.retentionDays` (default 7); a destroyed box's stay readable until then. Benchmark Phase 3 adds, when the hub's history store is on: `agentShare` on each bucket (the share of the minute the agent was working, waiting on the model inside a turn's generation, on tools, or idle), `throughput` (the box's agent turns aggregated as on `GET /perf/turns`) and `turns` (its latest 200 turns in the window: model, output tokens, duration, tokens/s, TTFT; no session or text).",
      successDescription: 'Minute buckets and work scores',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          query: z
            .object({
              since: z
                .string()
                .describe(
                  'ISO-8601 time or a duration back from now (`30m`, `24h`, `7d`). Default one hour ago; clamped to the retention.',
                )
                .optional(),
              until: z
                .string()
                .describe('ISO-8601 time or a duration back from now. Default now; exclusive.')
                .optional(),
              minTokens: z
                .int()
                .describe(
                  'Turns with fewer output tokens are left out of the tokens/s percentiles.',
                )
                .optional(),
            })
            .optional(),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(asReturned(boxPerfSchema)),
  agent: {
    get: hubContract
      .route({
        method: 'GET',
        path: '/boxes/{id}/agent',
        inputStructure: 'detailed',
        tags: ['Boxes'],
        summary: "Get the box's in-box coding-agent status snapshot",
        description:
          "Every reporting agent's live activity (working / idle / waiting / question / end-plan / …), plan/question payload and session title, from the persisted status store. Backs `agentbox agent state/wait-for/get-plan-question`.",
        successDescription: 'Agent state',
      })
      .errors(apiErrors('unauthorized', 'not_found', 'backend_unavailable'))
      .input(
        asReturned(z.object({ params: z.object({ id: z.string() }) }), {
          check: z.object({ params: z.object({ id: z.string() }) }),
        }),
      )
      .output(asReturned(agentStateSchema)),
    add: hubContract
      .route({
        method: 'POST',
        path: '/boxes/{id}/agent',
        inputStructure: 'detailed',
        tags: ['Boxes'],
        summary: 'Add an agent to an existing box',
        description:
          "Records the agent on the hub's box record and re-registers the box with its own token, so the box's `agents.list` hands it that agent's units (a service agent such as `openclaw`). The box's ctl then picks them up with `agentbox-ctl reload --agents`. Backs `agentbox openclaw <box>`.",
        successDescription: 'The box id and its agents',
      })
      .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
      .input(
        asReturned(
          z.object({ params: z.object({ id: z.string() }), body: z.object({ agent: z.string() }) }),
          { check: z.object({ params: z.object({ id: z.string() }) }) },
        ),
      )
      .output(
        asReturned(
          z.object({ boxId: z.string().optional(), agents: z.array(z.string()).optional() }),
        ),
      ),
  },
  checkpoint: hubContract
    .route({
      method: 'POST',
      path: '/boxes/{id}/checkpoint',
      inputStructure: 'detailed',
      tags: ['Checkpoints'],
      summary: 'Capture the box state as a project checkpoint',
      description:
        'Commits the box (docker commit / cloud snapshot) into the project checkpoint store on the hub machine, via provider.checkpoint.*. A durable project asset — it survives the box. Backs `agentbox checkpoint create`.',
      successDescription: 'Checkpoint captured',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          body: z
            .object({
              name: z.string().describe('Checkpoint name (auto-generated if omitted).').optional(),
              merged: z
                .boolean()
                .describe('docker: flatten to a single squashed layer (FROM scratch).')
                .optional(),
              setDefault: z
                .boolean()
                .describe("Also pin this as the project's default checkpoint.")
                .optional(),
              replace: z
                .boolean()
                .describe('Overwrite an existing checkpoint of the same name.')
                .optional(),
            })
            .optional(),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(asReturned(checkpointCreateResultSchema)),
  backup: hubContract
    .route({
      method: 'POST',
      path: '/boxes/{id}/backup',
      inputStructure: 'detailed',
      tags: ['Checkpoints'],
      summary: "Capture a bot: workspace + the agent's state dir, identity included",
      description:
        "Writes `<project>/.agentbox/bots/<bot>/<stamp>/` on the HUB's machine — a `workspace/` half, and (when the box's agent declares a state backup, i.e. `supportsBackup` on the box payload) a `state/` half holding the bot's IDENTITY: gateway token, channel pairings, history. Live databases go through SQLite's online-backup API, not a byte copy. Unlike a checkpoint, this is provider-neutral files, so a bot captured on e2b restores onto hetzner. The state half is BEST-EFFORT — a box whose agent cannot be reached still yields a usable workspace bundle, and the manifest's `state: false` says so. Mirrors `agentbox download --backup`; read back by `POST /projects/{id}/restore`. `state/` holds a live credential: it is written 0700 and `.agentbox/` is added to the project's .gitignore.",
      successDescription: 'Backup written',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          body: z
            .object({
              name: z
                .string()
                .describe(
                  'Bot name the bundle is filed under (default: the box name). A single path segment.',
                )
                .optional(),
              keep: z
                .int()
                .min(1)
                .describe('Backups to keep for this bot; older ones are pruned. Default 3.')
                .optional(),
              agent: z
                .string()
                .describe("Whose state to capture (default: the box's own recorded agent).")
                .optional(),
              all: z
                .boolean()
                .describe(
                  'Keep the generated dirs (node_modules, dist, build, .venv, ...) in the workspace half.',
                )
                .optional(),
            })
            .optional(),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(
      asReturned(
        z.object({
          ok: z.boolean(),
          bot: z.string(),
          stamp: z.string(),
          dir: z.string().describe("Absolute bundle dir on the HUB's machine."),
          agent: z.string().optional(),
          state: z
            .boolean()
            .describe('False when only the workspace was captured — no identity in this bundle.'),
          databases: z.array(z.string()).optional(),
          files: z.number(),
          pruned: z.array(z.string()),
          wroteGitignore: z.boolean(),
        }),
      ),
    ),
  upload: hubContract
    .route({
      method: 'POST',
      path: '/boxes/{id}/upload',
      inputStructure: 'detailed',
      tags: ['Box services'],
      summary: 'Push the host workspace into the box (`agentbox upload`)',
      description:
        "The host->box direction, the mirror of `agentbox download`. A git workspace merges the host branch into the box branch and overlays the host's uncommitted/untracked changes; a non-git workspace gets a plain file overlay. THE BOX WINS every conflict — nothing in the box is overwritten or reset, and the skipped host paths come back in `conflicts`. Needs the in-process host backend, and reads the workspace off the HUB'S OWN disk — a client on another machine cannot push its files this way, so `agentbox upload` refuses rather than uploading the hub's copy of the project.",
      successDescription: 'Workspace synced',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          body: z
            .object({
              all: z
                .boolean()
                .describe(
                  'Push the generated dirs (node_modules, dist, build, .venv, ...) too; non-git workspaces only (a git workspace reads `box.carryAll`).',
                )
                .optional(),
            })
            .optional(),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(
      asReturned(
        z.object({
          mode: z.enum(['git', 'files']),
          copied: z.int(),
          conflicts: z.array(z.string()),
        }),
      ),
    ),
  clone: hubContract
    .route({
      method: 'POST',
      path: '/boxes/{id}/clone',
      inputStructure: 'detailed',
      tags: ['Boxes'],
      summary: "New box from this box's workspace, with a fresh agent identity",
      description:
        "Exports the box's workspace files (gitignore/exclude aware, agent state dropped) into a new host project dir, then enqueues a normal create seeded from it. The agent's config volume and credential are deliberately NOT copied, so the clone onboards from scratch and gets its own identity — there is no `--with-state`. `.git` is not exported: the clone is a template, and a git-backed second box is what a plain create already gives you. Returns the create job; stream it via GET /jobs/{jobId}/logs — the create is enqueued in the ungated FOREGROUND lane, because the caller is blocked on that stream and must not queue behind background jobs. Backs `agentbox clone`.",
      successDescription: 'Clone staged; create job enqueued',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          body: z
            .object({
              name: z
                .string()
                .describe('Name for the new box (default `<source>-clone`).')
                .optional(),
              provider: z
                .string()
                .describe("Provider for the new box (default: the source box's).")
                .optional(),
              into: z
                .string()
                .describe(
                  "Dir for the clone's workspace ON THE HUB'S MACHINE (default `~/.agentbox/clones/<name>`, in the hub user's home); must be absent or empty. MUST BE ABSOLUTE — a working directory is client state that does not travel over an API, so a relative path is rejected with `invalid_request` rather than resolved against whatever directory the hub daemon was started in. `agentbox clone --into` resolves it against your cwd before sending.",
                )
                .optional(),
              all: z
                .boolean()
                .describe(
                  'Keep the generated dirs (node_modules, dist, build, .venv, ...) in the exported workspace.',
                )
                .optional(),
              persistent: z
                .boolean()
                .describe(
                  "Always-on clone. OMIT to inherit the source box's persistence (a clone of a service box is always-on too); `false` is an explicit opt-out. `true` against e2b/vercel is refused with `conflict` — their platform session cap makes an always-on box impossible.",
                )
                .optional(),
              gitIdentity: gitIdentitySchema.optional(),
            })
            .optional(),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(
      asReturned(
        z.object({
          jobId: z.string(),
          name: z.string(),
          workspace: z.string().describe("Host dir the clone's workspace was exported to."),
          provider: z.string(),
          files: z.int(),
          persistent: z
            .boolean()
            .describe(
              "The always-on flag resolved for the clone. Absent when neither the request nor the source box had an opinion, leaving it to the hub's `box.persistent`.",
            )
            .optional(),
          agent: z.string().optional(),
        }),
      ),
    ),
  open: hubContract
    .route({
      method: 'POST',
      path: '/boxes/{id}/open',
      inputStructure: 'detailed',
      tags: ['Box services'],
      summary: 'Open the box in a host app',
      description:
        'Launch the box in a host GUI app (Codex, VS Code/Cursor, cmux, Herdr, iTerm2) by re-shelling `agentbox open --in <app>`. Only works on a localhost hub running on macOS; a remote hub / non-macOS host refuses. An app must be installed and provider-eligible (e.g. Codex is Hetzner-only) — see GET /open-targets.',
      successDescription: 'Launched',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          body: z.object({
            app: z.enum(['claude', 'codex', 'herdr', 'cmux', 'vscode', 'iterm2', 'finder']),
          }),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(asReturned(z.object({ ok: z.literal(true) }))),
  instructions: {
    apply: hubContract
      .route({
        method: 'POST',
        path: '/boxes/{id}/instructions/apply',
        inputStructure: 'detailed',
        tags: ['Boxes'],
        summary: "Write the box owner's instructions into the box now",
        description:
          "Writes the box OWNER's current box instructions (`GET /settings/box-instructions`) into the running box, whoever asks; an owner with none removes the block. Answers `{boxId, status: applied|not-running, detail?}`; a box that is not running is not woken. Boxes get them at create and at a reassign on their own; this is for an edit made after.",
        successDescription: 'The outcome',
      })
      .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'backend_unavailable'))
      .input(
        asReturned(z.object({ params: z.object({ id: z.string().describe('Box id') }) }), {
          check: z.object({ params: z.object({ id: z.string() }) }),
        }),
      )
      .output(
        asReturned(
          z.object({
            boxId: z.string(),
            status: z.enum(['applied', 'not-running']),
            detail: z.string().optional(),
          }),
        ),
      ),
  },
  skills: {
    status: hubContract
      .route({
        method: 'GET',
        path: '/boxes/{id}/skills',
        inputStructure: 'detailed',
        tags: ['Skills'],
        summary: 'Library skills on a box',
        description:
          'The set this hub last served the box: `{boxId, recordedAt?, skills: [{name, version, current?, pending?, behind}]}`. `behind` = the box holds something other than current (it slept through an update or its sync failed).',
        successDescription: 'The box skills',
      })
      .errors(apiErrors('unauthorized', 'backend_unavailable'))
      .input(
        asReturned(z.object({ params: z.object({ id: z.string().describe('Box id') }) }), {
          check: z.object({ params: z.object({ id: z.string() }) }),
        }),
      )
      .output(asReturned(z.record(z.string(), z.any()))),
    sync: hubContract
      .route({
        method: 'POST',
        path: '/boxes/{id}/skills/sync',
        inputStructure: 'detailed',
        tags: ['Skills'],
        summary: "Sync a box's skills now",
        description:
          "Runs `agentbox-ctl skills sync` in the box over the provider's exec. Answers `{boxId, status: synced|failed|not-running, detail?}`; a box that is not running is not woken. Backs `agentbox skills update --box`.",
        successDescription: 'The outcome',
      })
      .errors(apiErrors('unauthorized', 'backend_unavailable'))
      .input(
        asReturned(z.object({ params: z.object({ id: z.string().describe('Box id') }) }), {
          check: z.object({ params: z.object({ id: z.string() }) }),
        }),
      )
      .output(asReturned(z.record(z.string(), z.any()))),
  },
  mcp: {
    status: hubContract
      .route({
        method: 'GET',
        path: '/boxes/{id}/mcp',
        inputStructure: 'detailed',
        tags: ['MCP'],
        summary: 'Library MCP servers on a box',
        description:
          "What the box was last served against what its bindings give it now: every server it holds plus every library server its owner can use, each with `placement`, `held`, `wanted`, `behind`, the box-scope `binding` and the box's last proxied call. Names and placements only: no url, command, env or secret state.",
        successDescription: 'The box MCP servers',
      })
      .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'backend_unavailable'))
      .input(
        asReturned(z.object({ params: z.object({ id: z.string().describe('Box id') }) }), {
          check: z.object({ params: z.object({ id: z.string() }) }),
        }),
      )
      .output(asReturned(boxMcpStatusSchema)),
    sync: hubContract
      .route({
        method: 'POST',
        path: '/boxes/{id}/mcp/sync',
        inputStructure: 'detailed',
        tags: ['MCP'],
        summary: "Sync a box's MCP servers now",
        description:
          "Runs `agentbox-ctl mcp sync` in the box over the provider's exec: the box re-reads its set, and running agent sessions refresh their tool lists. Answers `{boxId, status: synced|failed|not-running, detail?}`; a box that is not running is not woken (a stopped box re-reads its set when it starts, and the hub syncs a box after resuming it). A second sync while one still runs in the box answers `failed`. Backs `agentbox mcp sync <box>`.",
        successDescription: 'The outcome',
      })
      .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'backend_unavailable'))
      .input(
        asReturned(z.object({ params: z.object({ id: z.string().describe('Box id') }) }), {
          check: z.object({ params: z.object({ id: z.string() }) }),
        }),
      )
      .output(asReturned(boxMcpSyncSchema)),
  },
};

export const jobsContract = {
  list: hubContract
    .route({
      method: 'GET',
      path: '/jobs',
      tags: ['Jobs'],
      summary: 'List background jobs',
      description:
        "The unified job listing — the local file queue's create jobs merged with, on a control box, the control-plane create queue. Backs `agentbox queue list` and `agentbox hub jobs`.",
      successDescription: 'Jobs',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable'))
    .output(asReturned(z.object({ jobs: z.array(jobListItemSchema) }))),
  get: hubContract
    .route({
      method: 'GET',
      path: '/jobs/{id}',
      inputStructure: 'detailed',
      tags: ['Jobs'],
      summary: 'Get a create job status',
      successDescription: 'Job',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .input(
      asReturned(z.object({ params: z.object({ id: z.string() }) }), {
        check: z.object({ params: z.object({ id: z.string() }) }),
      }),
    )
    .output(asReturned(jobSchema)),
  cancel: hubContract
    .route({
      method: 'POST',
      path: '/jobs/{id}/cancel',
      inputStructure: 'detailed',
      tags: ['Jobs'],
      summary: 'Cancel a create job',
      description:
        "Stops a queued or running create. A queued job is dropped. A running one is stopped: the worker tears down the sandbox it had provisioned, and a box the create had already registered is destroyed. Waits for that (up to about two minutes) and returns the job's final status; a job already finished is returned unchanged. Backs `agentbox queue cancel` and `agentbox destroy` of a box that is still creating. A control-plane create job cannot be cancelled yet (`conflict`).",
      successDescription: 'The job after the cancel',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'backend_unavailable'))
    .input(
      asReturned(z.object({ params: z.object({ id: z.string() }) }), {
        check: z.object({ params: z.object({ id: z.string() }) }),
      }),
    )
    .output(
      asReturned(
        z.object({
          id: z.string(),
          status: z.enum(['queued', 'running', 'done', 'failed', 'cancelled']),
          boxId: z
            .string()
            .optional()
            .describe('The box the create had registered; destroyed by the cancel when present.'),
          boxDestroyed: z.boolean().optional(),
        }),
      ),
    ),
  loginCode: hubContract
    .route({
      method: 'POST',
      path: '/jobs/{id}/login-code',
      inputStructure: 'detailed',
      tags: ['Jobs'],
      summary: 'Deliver an OAuth login code to a create job',
      description:
        'Feeds a pasted Claude OAuth approval code to a create job that is awaiting a re-login. The create worker consumes it and completes the in-box login. The one interactive create affordance that survives.',
      successDescription: 'Accepted',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(
      asReturned(
        z.object({
          params: z.object({ id: z.string() }),
          body: z.object({ code: z.string().describe('The OAuth approval code.') }),
        }),
        { check: z.object({ params: z.object({ id: z.string() }) }) },
      ),
    )
    .output(asReturned(z.object({ ok: z.literal(true) }))),
};

/** Named the way the published document names them. */
export const boxesCommonSchemas = {
  PerfMinMaxAvg: { schema: perfMinMaxAvgSchema },
  PerfBucket: { schema: perfBucketSchema },
  BoxPerf: { schema: boxPerfSchema },
  Box: { schema: boxSchema },
  CreateBox: { schema: createBoxSchema },
  GitInfo: { schema: gitInfoSchema },
  GitOpBody: { schema: gitOpBodySchema },
  GitOpResult: { schema: gitOpResultSchema },
  Services: { schema: servicesSchema },
  AgentState: { schema: agentStateSchema },
  CheckpointCreateResult: { schema: checkpointCreateResultSchema },
  Job: { schema: jobSchema },
  JobListItem: { schema: jobListItemSchema },
};

export type BoxView = z.infer<typeof boxSchema>;
export type AgentState = z.infer<typeof agentStateSchema>;
export type BoxPerf = z.infer<typeof boxPerfSchema>;
export type JobRow = z.infer<typeof jobSchema>;
export type JobListRow = z.infer<typeof jobListItemSchema>;
export type CreateBoxBody = z.infer<typeof createBoxSchema>;
