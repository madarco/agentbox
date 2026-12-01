// Hand-rolled request validation for the public API boundary. The repo has no zod
// convention (validation is typeof-guards throughout); these mirror that style and
// return a discriminated result so routes stay a flat parse-then-act.
import type {
  CloneBoxInput,
  CreateBoxInput,
  CreateBoxOpts,
  RestoreProjectInput,
} from '@/lib/boxes/backend-types';
import type { ManagerBoxTarget, TimelineEventInput } from '@agentbox/relay';

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string; details?: unknown };

// 'none' = create the box without starting an agent (like `agentbox create`).
// The agents built into this release, and the DEFAULT accept-list — callers that
// can reach the registry (the route, via the `__AGENTBOX_HUB_SYSTEM` seam) pass
// their own so an agent registered by `agentbox agent add` is creatable too.
// Hardcoded for the same reason PROVIDERS below is: importing @agentbox/* here
// would pull it into the Next bundle.
export const AGENTS = ['claude', 'codex', 'opencode', 'pi', 'none'] as const;
/**
 * Agents that can be baked into a base. `AGENTS` includes the sentinel `none`,
 * which is a create-time "no agent" marker, not something installable — an
 * agentless base is an empty `agents` list, not `['none']`.
 */
const BAKEABLE_AGENTS = ['claude', 'codex', 'opencode', 'pi'] as const;
// Sandbox providers (mirrors @agentbox/config PROVIDER_NAMES; hardcoded to keep
// that package out of the Next bundle, like AGENTS above). The backend enforces
// that the chosen provider is actually configured on the host.
const PROVIDERS = [
  'docker',
  'daytona',
  'hetzner',
  'vercel',
  'e2b',
  'digitalocean',
  'remote-docker',
] as const;
// `screen` isn't lifecycle strictly speaking — it's the open-VNC prep step
// (point the in-box browser at the web app) — but it shares the exact
// POST /boxes/:id/:action shape and backend dispatch.
export const LIFECYCLE_ACTIONS = ['start', 'pause', 'resume', 'stop', 'destroy', 'screen'] as const;
export type LifecycleAction = (typeof LIFECYCLE_ACTIONS)[number];

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * `allowedAgents` is the accept-list for the `agent` field. It defaults to the
 * built-ins so this stays a pure, import-free function (and so the plane path,
 * which has no registry, keeps today's behaviour); the boxes route passes the
 * live registry ids, which is what lets a plugin agent be created at all.
 */
/**
 * Provider-shaped knobs the submitting machine resolved (size, location,
 * inbound, and the per-provider ones). Allowlisted rather than passed through:
 * `extraInboundCidrs` and `remoteHost` are the HUB's to set — one of them opens
 * a firewall and the other names an engine this hub owns — so a client that
 * sends either is refused rather than quietly obeyed.
 */
const PROVIDER_OPTION_KEYS = new Set([
  'size',
  'location',
  'inbound',
  'timeoutMs',
  'networkPolicy',
  'sandboxClass',
  'project',
  'portless',
  // A typed `--location`: hetzner never fails over a pinned box. The
  // control-plane worker reads it from here (it is not a portable opts key).
  'locationPinned',
  // `box.swap` (hetzner / digitalocean), emitted when not `auto`.
  'swap',
]);
const HUB_OWNED_PROVIDER_OPTION_KEYS = new Set(['extraInboundCidrs', 'remoteHost']);

function parseProviderOptions(
  value: unknown,
): Parsed<Record<string, string | number | boolean> | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  if (!isObject(value)) return { ok: false, message: 'opts.providerOptions must be an object' };
  const out: Record<string, string | number | boolean> = {};
  for (const [key, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (HUB_OWNED_PROVIDER_OPTION_KEYS.has(key)) {
      return {
        ok: false,
        message: `opts.providerOptions.${key} is set by the hub, not the client`,
      };
    }
    if (!PROVIDER_OPTION_KEYS.has(key)) {
      return { ok: false, message: `opts.providerOptions.${key} is not a known provider option` };
    }
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      return {
        ok: false,
        message: `opts.providerOptions.${key} must be a string, number or boolean`,
      };
    }
    out[key] = v;
  }
  return { ok: true, value: Object.keys(out).length > 0 ? out : undefined };
}

export function parseCreateBox(
  body: unknown,
  allowedAgents: readonly string[] = AGENTS,
): Parsed<CreateBoxInput> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { projectId, repoUrl, agent, provider, name, prompt, fromBranch, setupWizard } = body;
  const { agentArgs, startAgent, foreground, opts, managerId, repoKey, requester } = body;
  const { repoUrlAsWritten, projectSubdir } = body;
  // Exactly one of projectId / repoUrl: projectId → a registered project on the
  // hub's machine (local file queue); repoUrl → the origin the control-plane
  // worker clones (no local checkout).
  const hasProject = typeof projectId === 'string' && projectId.length > 0;
  const hasRepo = typeof repoUrl === 'string' && repoUrl.length > 0;
  if (!hasProject && !hasRepo) {
    return { ok: false, message: 'one of projectId or repoUrl is required (string)' };
  }
  // Exactly one: the backend forks on `repoUrl` (clone) vs `projectId` (local
  // workspace), so sending both is ambiguous — repoUrl would win and silently
  // skip a valid local checkout.
  if (hasProject && hasRepo) {
    return { ok: false, message: 'send exactly one of projectId or repoUrl, not both' };
  }
  if (projectId !== undefined && typeof projectId !== 'string') {
    return { ok: false, message: 'projectId must be a string' };
  }
  if (repoUrl !== undefined && typeof repoUrl !== 'string') {
    return { ok: false, message: 'repoUrl must be a string' };
  }
  if (typeof agent !== 'string' || !allowedAgents.includes(agent)) {
    return {
      ok: false,
      message: `agent must be one of ${allowedAgents.join(', ')}`,
      details: { got: agent },
    };
  }
  // A host-qualified `docker:<alias>` / `remote-docker:<alias>` spec picks a
  // registered remote-docker host (alias rule mirrors the hosts registry). The
  // backend validates the alias exists; here we only gate the shape.
  const isHostSpec =
    typeof provider === 'string' &&
    /^(?:docker|remote-docker):[A-Za-z0-9][A-Za-z0-9._-]*$/.test(provider);
  // A name outside the built-in list may still be a registered provider PLUGIN.
  // The plugin registry lives behind @agentbox/sandbox-core, which must stay out
  // of the Next bundle (see PROVIDERS above), so this boundary only checks the
  // SHAPE of an unknown name — the backend resolves it against the registry and
  // rejects it there with a precise message.
  if (
    provider !== undefined &&
    !isHostSpec &&
    (typeof provider !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(provider))
  ) {
    return {
      ok: false,
      message: `provider must be one of ${PROVIDERS.join(', ')}, a registered plugin provider, or a docker:<host> spec`,
      details: { got: provider },
    };
  }
  if (name !== undefined && typeof name !== 'string')
    return { ok: false, message: 'name must be a string' };
  if (prompt !== undefined && typeof prompt !== 'string')
    return { ok: false, message: 'prompt must be a string' };
  const fb = optionalString(fromBranch, 'fromBranch');
  if (!fb.ok) return fb;
  const sw = optionalBool(setupWizard, 'setupWizard');
  if (!sw.ok) return sw;
  const aa = optionalStringArray(agentArgs, 'agentArgs');
  if (!aa.ok) return aa;
  const sa = optionalBool(startAgent, 'startAgent');
  if (!sa.ok) return sa;
  const fg = optionalBool(foreground, 'foreground');
  if (!fg.ok) return fg;
  const po = parseCreateBoxOpts(opts);
  if (!po.ok) return po;
  const mid = optionalManagerId(managerId, 'managerId');
  if (!mid.ok) return mid;
  if (repoKey !== undefined && !isRepoKey(repoKey)) {
    return { ok: false, message: 'repoKey must be a repo key (host/path or local:…)' };
  }
  const asWritten = optionalString(repoUrlAsWritten, 'repoUrlAsWritten');
  if (!asWritten.ok) return asWritten;
  if (asWritten.value !== undefined && asWritten.value.length > 1024) {
    return { ok: false, message: 'repoUrlAsWritten too long (max 1024 chars)' };
  }
  const req = parseRequester(requester);
  if (!req.ok) return req;
  const sub = parseProjectSubdir(projectSubdir, 'projectSubdir');
  if (!sub.ok) return sub;
  return {
    ok: true,
    value: {
      ...(req.value && hasRepo ? { requester: req.value } : {}),
      // Part of the box's checkpoint key (docs/hub-checkpoints-plan.md).
      ...(sub.value && hasRepo ? { projectSubdir: sub.value } : {}),
      // The origin as the PC spells it, when `repoUrl` is its ssh-alias
      // expansion. Only named in errors (docs/ssh-alias-remotes-plan.md).
      ...(asWritten.value && hasRepo ? { repoUrlAsWritten: asWritten.value } : {}),
      ...(mid.value ? { managerId: mid.value } : {}),
      // The repo key the sender computed with its own ssh aliases expanded. The
      // hub cannot recompute it, and the PC filed the seed under its slug.
      ...(typeof repoKey === 'string' && hasRepo ? { repoKey } : {}),
      projectId: hasProject ? (projectId as string) : undefined,
      repoUrl: hasRepo ? (repoUrl as string) : undefined,
      agent: agent as CreateBoxInput['agent'],
      provider: provider as CreateBoxInput['provider'],
      name,
      prompt,
      agentArgs: aa.value,
      startAgent: sa.value,
      foreground: fg.value,
      fromBranch: fb.value,
      setupWizard: sw.value,
      opts: po.value,
    },
  };
}

// The CLI's box-shaping create knobs (see CreateBoxOpts). Every field optional;
// absent → the worker's config default. Kept permissive on the value types (the
// backend + provider validate the semantics) — this only guards the wire shape.
function parseCreateBoxOpts(v: unknown): Parsed<CreateBoxOpts | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (!isObject(v)) return { ok: false, message: 'opts must be a JSON object' };
  const out: CreateBoxOpts = {};
  const strFields = [
    'image',
    'snapshot',
    'memory',
    'cpus',
    'pidsLimit',
    'disk',
    'size',
    'location',
    'inbound',
    'useBranch',
    'imageRegistry',
    'remoteHost',
    'sessionName',
  ] as const;
  for (const f of strFields) {
    const r = optionalString(v[f], `opts.${f}`);
    if (!r.ok) return r;
    if (r.value !== undefined) (out as Record<string, unknown>)[f] = r.value;
  }
  const boolFields = [
    'hostSnapshot',
    'withPlaywright',
    'withEnv',
    'vnc',
    'persistent',
    'resync',
    'sharedDockerCache',
    'portless',
    'build',
    'credentialSync',
    'dangerouslySkipPermissions',
    'carryYes',
    'carrySkip',
    'carryAsk',
    'locationPinned',
  ] as const;
  for (const f of boolFields) {
    const r = optionalBool(v[f], `opts.${f}`);
    if (!r.ok) return r;
    if (r.value !== undefined) (out as Record<string, unknown>)[f] = r.value;
  }
  // Joined under a checkpoint store dir by the worker: a name, never a path.
  if (out.snapshot !== undefined && !isCheckpointName(out.snapshot)) {
    return { ok: false, message: 'opts.snapshot must be a checkpoint name' };
  }
  if (v.snapshotSource !== undefined) {
    if (v.snapshotSource !== 'flag' && v.snapshotSource !== 'default') {
      return { ok: false, message: 'opts.snapshotSource must be one of flag, default' };
    }
    out.snapshotSource = v.snapshotSource;
  }
  const po = parseProviderOptions(v['providerOptions']);
  if (!po.ok) return po;
  if (po.value) out.providerOptions = po.value;
  const bd = optionalNumber(v.bundleDepth, 'opts.bundleDepth');
  if (!bd.ok) return bd;
  if (bd.value !== undefined) out.bundleDepth = bd.value;
  const ef = optionalStringArray(v.envFiles, 'opts.envFiles');
  if (!ef.ok) return ef;
  if (ef.value !== undefined) out.envFiles = ef.value;
  if (v.gitPushMode !== undefined) {
    const modes = ['auto', 'relay', 'lease', 'direct'];
    if (typeof v.gitPushMode !== 'string' || !modes.includes(v.gitPushMode)) {
      return { ok: false, message: `opts.gitPushMode must be one of ${modes.join(', ')}` };
    }
    out.gitPushMode = v.gitPushMode as CreateBoxOpts['gitPushMode'];
  }
  // carry: ResolvedCarryEntry[] (opaque host-path metadata the worker reads).
  if (v.carry !== undefined) {
    if (!Array.isArray(v.carry)) return { ok: false, message: 'opts.carry must be an array' };
    out.carry = v.carry;
  }
  // Other agents' host logins to seed as model auth. Parsed rather than dropped:
  // the backend has always read this field, so without it the key was dead.
  const bc = optionalStringArray(v.borrowCredentials, 'opts.borrowCredentials');
  if (!bc.ok) return bc;
  if (bc.value !== undefined) out.borrowCredentials = bc.value;
  // Library skill selection (`--skills`, `--skip-skills`, `--no-skills`).
  if (v.skills !== undefined) {
    if (!isObject(v.skills)) return { ok: false, message: 'opts.skills must be a JSON object' };
    const sk = v.skills;
    const skills: NonNullable<CreateBoxOpts['skills']> = {};
    if (sk.none !== undefined) {
      if (typeof sk.none !== 'boolean')
        return { ok: false, message: 'opts.skills.none must be a boolean' };
      if (sk.none) skills.none = true;
    }
    for (const key of ['include', 'exclude'] as const) {
      const list = optionalStringArray(sk[key], `opts.skills.${key}`);
      if (!list.ok) return list;
      if (list.value !== undefined) {
        const bad = list.value.find((n) => !/^[a-z0-9][a-z0-9-]{0,63}$/.test(n));
        if (bad !== undefined)
          return { ok: false, message: `opts.skills.${key}: invalid skill name '${bad}'` };
        skills[key] = list.value;
      }
    }
    out.skills = skills;
  }
  // Named LLM account per agent (`{ "claude": "work" }`). Only the shape here:
  // the backend resolves it against this machine's account store.
  if (v.accounts !== undefined) {
    if (v.accounts === null || typeof v.accounts !== 'object' || Array.isArray(v.accounts)) {
      return { ok: false, message: 'opts.accounts must be an object of { agent: account }' };
    }
    const accounts: Record<string, string> = {};
    for (const [agent, id] of Object.entries(v.accounts as Record<string, unknown>)) {
      if (typeof id !== 'string' || !ACCOUNT_ID_RE.test(id)) {
        return { ok: false, message: `opts.accounts.${agent} must be an account name` };
      }
      accounts[agent] = id;
    }
    out.accounts = accounts;
  }
  if (v.llmProxy !== undefined) {
    if (v.llmProxy !== 'off' && v.llmProxy !== 'forward') {
      return { ok: false, message: "opts.llmProxy must be 'off' or 'forward'" };
    }
    out.llmProxy = v.llmProxy;
  }
  // The requester's committer identity. It lands in `git config` inside the
  // box, so a newline is refused here rather than trusted to quoting there.
  if (v.gitIdentity !== undefined) {
    const gi = v.gitIdentity;
    if (!isObject(gi)) {
      return { ok: false, message: 'opts.gitIdentity must be an object of { name, email }' };
    }
    const problem =
      gitIdentityFieldProblem(gi.name, 'opts.gitIdentity.name') ??
      gitIdentityFieldProblem(gi.email, 'opts.gitIdentity.email');
    if (problem) return { ok: false, message: problem };
    out.gitIdentity = { name: (gi.name as string).trim(), email: (gi.email as string).trim() };
  }
  // promptAnswers: PromptAnswer[] — the client's answers to create-preflight.
  // Only the shape is checked here; the backend matches each id against the
  // question it actually asks, and refuses a stale one.
  if (v.promptAnswers !== undefined) {
    if (!Array.isArray(v.promptAnswers)) {
      return { ok: false, message: 'opts.promptAnswers must be an array' };
    }
    for (const [i, a] of v.promptAnswers.entries()) {
      if (!isObject(a) || typeof a.id !== 'string' || typeof a.value !== 'string') {
        return {
          ok: false,
          message: `opts.promptAnswers[${String(i)}] must be { id: string, value: string }`,
        };
      }
    }
    out.promptAnswers = v.promptAnswers;
  }
  return { ok: true, value: out };
}

// Body of POST /api/v1/projects/:id/create-preflight. The project comes from the
// path (resolved server-side, never a client path); the agent decides which
// agent-specific gates run.
export function parseCreatePreflight(
  body: unknown,
): Parsed<{ agent: string; provider?: string; carryAsk?: boolean }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const agent = typeof body.agent === 'string' ? body.agent.trim() : '';
  if (agent.length === 0) return { ok: false, message: 'agent is required (string)' };
  const provider = optionalString(body.provider, 'provider');
  if (!provider.ok) return provider;
  // `carryAsk` re-opens a carry approval this project already gave, so a client
  // can show the table again — the preflight is where a GUI would offer that.
  const carryAsk = optionalBool(body.carryAsk, 'carryAsk');
  if (!carryAsk.ok) return carryAsk;
  return {
    ok: true,
    value: {
      agent,
      ...(provider.value !== undefined ? { provider: provider.value } : {}),
      ...(carryAsk.value !== undefined ? { carryAsk: carryAsk.value } : {}),
    },
  };
}

// Rename a box: set (or clear, with an empty string) its cosmetic display label.
// The backend trims + clears on blank; here we only enforce the shape + a length
// cap (matching the CLI's --set-name cap).
export function parseRenameBox(body: unknown): Parsed<{ displayName: string }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { displayName } = body;
  if (typeof displayName !== 'string') {
    return {
      ok: false,
      message: 'displayName is required (string; empty string clears the label)',
    };
  }
  if (displayName.trim().length > 60) {
    return { ok: false, message: 'displayName too long (max 60 chars)' };
  }
  return { ok: true, value: { displayName } };
}

export function parseAnswer(
  body: unknown,
): Parsed<{ answer: 'y' | 'n'; cancelled?: boolean; openedByClient?: boolean }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { answer, cancelled, openedByClient } = body;
  if (answer !== 'y' && answer !== 'n') return { ok: false, message: "answer must be 'y' or 'n'" };
  // `open-link` only: the client opened the URL itself, so the host must not
  // open it again (on a control box that would pop a tab nobody can see).
  if (openedByClient !== undefined && typeof openedByClient !== 'boolean') {
    return { ok: false, message: 'openedByClient must be a boolean when present' };
  }
  // `cancelled` marks a *dismissal* distinctly from a plain deny in the audit
  // trail (the `agent approve --cancel` capability). Optional; still resolves the
  // parked action as not-approved, so a missing/false value is a normal deny/allow.
  if (cancelled !== undefined && typeof cancelled !== 'boolean') {
    return { ok: false, message: 'cancelled must be a boolean when present' };
  }
  return {
    ok: true,
    value: {
      answer,
      ...(cancelled === true ? { cancelled: true } : {}),
      ...(openedByClient === true ? { openedByClient: true } : {}),
    },
  };
}

export function parseLoginCode(body: unknown): Parsed<{ code: string }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { code } = body;
  if (typeof code !== 'string' || code.trim().length === 0) {
    return { ok: false, message: 'code is required (non-empty string)' };
  }
  return { ok: true, value: { code: code.trim() } };
}

// `POST /projects` takes exactly one of two bodies: `{ path }` registers a folder
// that already exists; `{ parent, name, git? }` creates `<parent>/<name>` first.
export type ProjectRequest =
  | { kind: 'register'; path: string }
  | { kind: 'create'; parent: string; name: string; git: boolean };

// One path segment: letters, digits, `.`, `_`, `-`; no leading dot; max 100 chars.
// Duplicated from `lib/boxes/create-project.ts` on purpose — this module imports
// nothing (see the header) so the client-side modal can share it.
export const PROJECT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function parseProject(body: unknown): Parsed<ProjectRequest> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { path, parent, name, git } = body;
  const hasPath = typeof path === 'string' && path.length > 0;
  const hasCreate = parent !== undefined || name !== undefined || git !== undefined;
  // Exactly one shape: `path` would otherwise win and silently skip the create.
  if (hasPath && hasCreate) {
    return { ok: false, message: 'send either { path } or { parent, name }, not both' };
  }
  if (hasPath) return { ok: true, value: { kind: 'register', path } };
  if (!hasCreate) {
    return {
      ok: false,
      message: 'path (register a folder) or parent + name (create one) is required',
    };
  }
  if (typeof parent !== 'string' || parent.length === 0) {
    return { ok: false, message: 'parent is required (absolute directory path)' };
  }
  if (typeof name !== 'string' || !PROJECT_NAME_RE.test(name)) {
    return {
      ok: false,
      message:
        'name must be a single folder name (letters, digits, . _ -; no leading dot, no slashes)',
    };
  }
  const g = optionalBool(git, 'git');
  if (!g.ok) return g;
  return { ok: true, value: { kind: 'create', parent, name, git: g.value ?? false } };
}

/**
 * `POST /boxes/:id/clone`.
 *
 * **`into` must be ABSOLUTE.** A working directory is CLIENT state and does not
 * travel over an API: the hub is a long-lived daemon started in some arbitrary
 * directory, and the web UI and the tray have no cwd at all. Resolving a
 * relative path here would land the clone's workspace — and its project
 * registration — somewhere nobody asked for, so the caller resolves it against
 * its own cwd and this refuses anything else by name. `agentbox clone --into`
 * does exactly that before it sends the request.
 *
 * `persistent` is deliberately TRI-STATE: absent means "inherit the source
 * box's", which is not the same as `false`.
 */
export function parseCloneBox(body: unknown): Parsed<CloneBoxInput> {
  if (body === undefined || body === null) return { ok: true, value: {} };
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { name, provider, into, all, persistent } = body;

  const out: CloneBoxInput = {};
  const str = (v: unknown, field: string): Parsed<string | undefined> => {
    if (v === undefined || v === null) return { ok: true, value: undefined };
    if (typeof v !== 'string') return { ok: false, message: `${field} must be a string` };
    const t = v.trim();
    return { ok: true, value: t.length > 0 ? t : undefined };
  };

  const n = str(name, 'name');
  if (!n.ok) return n;
  if (n.value !== undefined) out.name = n.value;

  const p = str(provider, 'provider');
  if (!p.ok) return p;
  if (p.value !== undefined) out.provider = p.value;

  const i = str(into, 'into');
  if (!i.ok) return i;
  if (i.value !== undefined) {
    if (!isAbsolutePosixOrWin32(i.value)) {
      return {
        ok: false,
        message:
          `into must be an absolute path (got "${i.value}") — it names a directory on the hub's ` +
          'machine, which has no notion of your working directory',
      };
    }
    out.into = i.value;
  }

  if (all !== undefined && typeof all !== 'boolean') {
    return { ok: false, message: 'all must be a boolean' };
  }
  if (all === true) out.all = true;

  if (persistent !== undefined && typeof persistent !== 'boolean') {
    return { ok: false, message: 'persistent must be a boolean' };
  }
  if (typeof persistent === 'boolean') out.persistent = persistent;

  if (body.gitIdentity !== undefined) {
    const gi = body.gitIdentity;
    if (!isObject(gi)) {
      return { ok: false, message: 'gitIdentity must be an object of { name, email }' };
    }
    const problem =
      gitIdentityFieldProblem(gi.name, 'gitIdentity.name') ??
      gitIdentityFieldProblem(gi.email, 'gitIdentity.email');
    if (problem) return { ok: false, message: problem };
    out.gitIdentity = { name: (gi.name as string).trim(), email: (gi.email as string).trim() };
  }

  return { ok: true, value: out };
}

/**
 * Absolute by POSIX **or** Windows rules, deliberately — this runs in the hub,
 * which may be a different OS from the client that resolved the path, so
 * `node:path.isAbsolute` (which only knows the platform it runs on) would reject
 * a legitimate `C:\\…` from a Windows CLI talking to a Linux control box.
 */
function isAbsolutePosixOrWin32(p: string): boolean {
  return p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

export function isLifecycleAction(v: string): v is LifecycleAction {
  return (LIFECYCLE_ACTIONS as readonly string[]).includes(v);
}

// ── provider install / bake ──
// A community provider has credentials to set and (often) a base to bake, so
// rejecting unknown names here would leave a registered plugin creatable but
// unconfigurable. Same treatment as `parseCreateBox`: check only the SHAPE of an
// unknown name — the plugin registry lives behind @agentbox/sandbox-core, which
// stays out of the Next bundle — and let the backend resolve it against the
// registry and reject it there with a precise message.
export function isProviderId(v: string): boolean {
  return (PROVIDERS as readonly string[]).includes(v) || /^[a-z][a-z0-9-]{0,39}$/.test(v);
}

// Credential fields are a provider-specific record of string values (e.g.
// { apiKey }, { token }, { token, teamId?, projectId? }). We only enforce the
// generic shape here; each provider's setter validates the specific fields.
export function parseProviderCredentials(body: unknown): Parsed<Record<string, string>> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(body)) {
    if (typeof v !== 'string') return { ok: false, message: `field ${k} must be a string` };
    out[k] = v;
  }
  if (Object.keys(out).length === 0) {
    return { ok: false, message: 'at least one credential field is required' };
  }
  return { ok: true, value: out };
}

// A size is an opaque, provider-specific string (`cx43`, `4`, `4-8-10`) — the
// provider's own parser is the only thing that can judge it, so this checks
// nothing but presence.
export interface SizeCheckQuery {
  size: string;
  location?: string;
  /** The create's agent: picks the variant snapshot whose regions/disk are checked. */
  agent?: string;
  /** The create's project: its config supplies the default size. */
  projectId?: string;
}

export function parseSizeCheck(body: unknown): Parsed<SizeCheckQuery> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const size = optionalString(body['size'], 'size');
  if (!size.ok) return size;
  const location = optionalString(body['location'], 'location');
  if (!location.ok) return location;
  const agent = optionalString(body['agent'], 'agent');
  if (!agent.ok) return agent;
  const projectId = optionalString(body['projectId'], 'projectId');
  if (!projectId.ok) return projectId;
  const where = location.value?.trim();
  // `location` alone is a valid question: "can the DEFAULT size go there?".
  if (size.value === undefined && !where) {
    return { ok: false, message: 'size or location is required' };
  }
  return {
    ok: true,
    value: {
      size: size.value ?? '',
      ...(where ? { location: where } : {}),
      ...(agent.value?.trim() ? { agent: agent.value.trim() } : {}),
      ...(projectId.value?.trim() ? { projectId: projectId.value.trim() } : {}),
    },
  };
}

export function parseProviderPrepare(body: unknown): Parsed<{
  force?: boolean;
  agentSettings?: Record<string, Record<string, string | boolean>>;
  agents?: string[];
  build?: boolean;
  size?: string;
  location?: string;
  name?: string;
}> {
  // An empty/absent body is valid (bake with defaults).
  if (body === undefined || body === null) return { ok: true, value: {} };
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { force, agentSettings, agents, build, size, location, name } = body;
  const fb = optionalBool(force, 'force');
  if (!fb.ok) return fb;
  const settings = optionalAgentSettings(agentSettings);
  if (!settings.ok) return settings;
  const ag = optionalStringArray(agents, 'agents');
  if (!ag.ok) return ag;
  // Reject an unknown agent rather than baking a base that silently lacks it.
  const badAgent = (ag.value ?? []).find(
    (a) => !BAKEABLE_AGENTS.includes(a as (typeof BAKEABLE_AGENTS)[number]),
  );
  if (badAgent !== undefined) {
    return { ok: false, message: `agents must each be one of ${BAKEABLE_AGENTS.join(', ')}` };
  }
  // Bake inputs (not routing): `--build` forces a local docker build; size /
  // location / name are the fixed-at-bake-time knobs threaded from the CLI. Each
  // falls back to the hub's effective config in the worker when absent here.
  const bb = optionalBool(build, 'build');
  if (!bb.ok) return bb;
  const sz = optionalString(size, 'size');
  if (!sz.ok) return sz;
  const loc = optionalString(location, 'location');
  if (!loc.ok) return loc;
  const nm = optionalString(name, 'name');
  if (!nm.ok) return nm;
  return {
    ok: true,
    value: {
      force: fb.value,
      agentSettings: settings.value,
      agents: ag.value,
      build: bb.value,
      size: sz.value,
      location: loc.value,
      name: nm.value,
    },
  };
}

// ── remote-docker host aliases ──
// Mirrors isValidAlias in @agentbox/sandbox-remote-docker; replicated (not imported)
// to keep that package out of the Next bundle, like PROVIDERS/AGENTS above.
const HOST_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isValidHostAlias(v: string): boolean {
  return HOST_ALIAS_RE.test(v);
}

/** A private key large enough to be one, small enough not to be an upload. */
const MAX_IDENTITY_BYTES = 16 * 1024;

export interface HostUpsert {
  alias: string;
  ssh: string;
  default?: boolean;
  /**
   * The portable expansion of `ssh`, for a host shared BY another machine: an
   * `~/.ssh/config` alias means nothing here, so a sharing client sends what
   * `ssh -G` resolved.
   */
  connection?: { host: string; user?: string; port?: number };
  /**
   * PEM of the private key this hub should dial with. Written to the hub's own
   * key dir; never stored in the registry and never echoed back.
   */
  identity?: string;
}

export function parseHostUpsert(body: unknown): Parsed<HostUpsert> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { alias, ssh, default: dflt, connection, identity } = body;
  if (typeof alias !== 'string' || !isValidHostAlias(alias)) {
    return {
      ok: false,
      message: 'alias must be a plain name (letters, digits, ., _, -; no @, :, /)',
    };
  }
  if (typeof ssh !== 'string' || ssh.trim().length === 0) {
    return { ok: false, message: 'ssh is required (an ~/.ssh/config alias or [user@]host[:port])' };
  }
  const db = optionalBool(dflt, 'default');
  if (!db.ok) return db;

  const value: HostUpsert = { alias, ssh: ssh.trim(), default: db.value };

  if (connection !== undefined) {
    if (!isObject(connection)) return { ok: false, message: 'connection must be an object' };
    const { host, user, port } = connection;
    if (typeof host !== 'string' || host.trim().length === 0) {
      return { ok: false, message: 'connection.host is required when connection is given' };
    }
    // A host that is itself an alias would defeat the point of sending one.
    if (/[@/\s]/.test(host.trim())) {
      return { ok: false, message: 'connection.host must be a hostname or IP' };
    }
    const conn: NonNullable<HostUpsert['connection']> = { host: host.trim() };
    if (user !== undefined) {
      if (typeof user !== 'string' || user.trim().length === 0) {
        return { ok: false, message: 'connection.user must be a non-empty string' };
      }
      conn.user = user.trim();
    }
    if (port !== undefined) {
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
        return { ok: false, message: 'connection.port must be a port number' };
      }
      conn.port = port;
    }
    value.connection = conn;
  }

  if (identity !== undefined) {
    if (typeof identity !== 'string' || !identity.includes('PRIVATE KEY')) {
      return { ok: false, message: 'identity must be a PEM-encoded private key' };
    }
    if (Buffer.byteLength(identity, 'utf8') > MAX_IDENTITY_BYTES) {
      return { ok: false, message: 'identity is too large to be a private key' };
    }
    if (!value.connection) {
      // Without the expansion the key has nothing to authenticate against: the
      // `ssh` string may be an alias this machine cannot resolve.
      return { ok: false, message: 'identity requires connection (send the ssh -G expansion)' };
    }
    value.identity = identity;
  }

  return { ok: true, value };
}

// ── git operations ──
export const GIT_OPS = ['checkout', 'branch', 'pull', 'push', 'push-host'] as const;
export type GitOp = (typeof GIT_OPS)[number];

export function isGitOp(v: string): v is GitOp {
  return (GIT_OPS as readonly string[]).includes(v);
}

// Host apps a box can be launched in (mirrors OPEN_IN_APPS in the CLI's
// _open-in.ts; hardcoded to keep @agentbox/* out of the Next bundle).
export const OPEN_IN_APPS = [
  'claude',
  'codex',
  'herdr',
  'cmux',
  'vscode',
  'iterm2',
  'finder',
] as const;
export type OpenInApp = (typeof OPEN_IN_APPS)[number];

export function isOpenInApp(v: string): v is OpenInApp {
  return (OPEN_IN_APPS as readonly string[]).includes(v);
}

export function parseOpenIn(body: unknown): Parsed<{ app: OpenInApp }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { app } = body;
  if (typeof app !== 'string' || !isOpenInApp(app)) {
    return {
      ok: false,
      message: `app must be one of ${OPEN_IN_APPS.join(', ')}`,
      details: { got: app },
    };
  }
  return { ok: true, value: { app } };
}

function optionalString(v: unknown, field: string): Parsed<string | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== 'string') return { ok: false, message: `${field} must be a string` };
  return { ok: true, value: v };
}

function optionalBool(v: unknown, field: string): Parsed<boolean | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== 'boolean') return { ok: false, message: `${field} must be a boolean` };
  return { ok: true, value: v };
}
function optionalNumber(v: unknown, field: string): Parsed<number | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== 'number' || !Number.isFinite(v))
    return { ok: false, message: `${field} must be a number` };
  return { ok: true, value: v };
}

// Extra passthrough flags for a git op (e.g. --tags, --force-with-lease). Every
// element must be a string; an absent/empty list is normalized to undefined so
// it stays out of the RPC params hash the relay's host-initiated token binds to.
function optionalStringArray(v: unknown, field: string): Parsed<string[] | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(v)) return { ok: false, message: `${field} must be an array of strings` };
  for (const el of v) {
    if (typeof el !== 'string')
      return { ok: false, message: `${field} must be an array of strings` };
  }
  return { ok: true, value: v.length > 0 ? (v as string[]) : undefined };
}

/**
 * `agentSettings` — `{ "<agent>": { "<key>": string|boolean } }`.
 *
 * Shape-checked, not value-checked: which settings an agent declares is a
 * RUNTIME fact (a hub may carry an agent package this caller does not, and vice
 * versa), so rejecting an unrecognised key here would make the API refuse a
 * perfectly valid bake. The bake itself resolves each value through the agent's
 * own declaration, where an unknown key is simply not consumed.
 */
function optionalAgentSettings(
  v: unknown,
): Parsed<Record<string, Record<string, string | boolean>> | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  const bad = {
    ok: false as const,
    message: 'agentSettings must be an object of {agent: {key: string|boolean}}',
  };
  if (!isObject(v)) return bad;
  const out: Record<string, Record<string, string | boolean>> = {};
  for (const [agent, values] of Object.entries(v)) {
    if (!isObject(values)) return bad;
    const block: Record<string, string | boolean> = {};
    for (const [key, value] of Object.entries(values)) {
      if (typeof value !== 'string' && typeof value !== 'boolean') return bad;
      block[key] = value;
    }
    out[agent] = block;
  }
  return { ok: true, value: Object.keys(out).length > 0 ? out : undefined };
}

export function parseGitCheckout(body: unknown): Parsed<{ branch: string; args?: string[] }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { branch } = body;
  if (typeof branch !== 'string' || branch.trim().length === 0) {
    return { ok: false, message: 'branch is required (non-empty string)' };
  }
  const args = optionalStringArray(body.args, 'args');
  if (!args.ok) return args;
  return { ok: true, value: { branch, args: args.value } };
}

export function parseGitBranch(body: unknown): Parsed<{ name: string; from?: string }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { name, from } = body;
  if (typeof name !== 'string' || name.trim().length === 0) {
    return { ok: false, message: 'name is required (non-empty string)' };
  }
  const f = optionalString(from, 'from');
  if (!f.ok) return f;
  return { ok: true, value: { name, from: f.value } };
}

export function parseGitPush(
  body: unknown,
): Parsed<{ remote?: string; force?: boolean; args?: string[] }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const remote = optionalString(body.remote, 'remote');
  if (!remote.ok) return remote;
  const force = optionalBool(body.force, 'force');
  if (!force.ok) return force;
  const args = optionalStringArray(body.args, 'args');
  if (!args.ok) return args;
  return { ok: true, value: { remote: remote.value, force: force.value, args: args.value } };
}

export function parseGitPull(
  body: unknown,
): Parsed<{ remote?: string; ffOnly?: boolean; args?: string[] }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const remote = optionalString(body.remote, 'remote');
  if (!remote.ok) return remote;
  const ffOnly = optionalBool(body.ffOnly, 'ffOnly');
  if (!ffOnly.ok) return ffOnly;
  const args = optionalStringArray(body.args, 'args');
  if (!args.ok) return args;
  return { ok: true, value: { remote: remote.value, ffOnly: ffOnly.value, args: args.value } };
}

export function parseGitPushHost(
  body: unknown,
): Parsed<{ as?: string; force?: boolean; args?: string[] }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const as = optionalString(body.as, 'as');
  if (!as.ok) return as;
  const force = optionalBool(body.force, 'force');
  if (!force.ok) return force;
  const args = optionalStringArray(body.args, 'args');
  if (!args.ok) return args;
  return { ok: true, value: { as: as.value, force: force.value, args: args.value } };
}

export function parseServiceRestart(body: unknown): Parsed<{ name?: string }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const name = optionalString(body.name, 'name');
  if (!name.ok) return name;
  return { ok: true, value: { name: name.value } };
}

// ── checkpoints ──
// Capture a box state as a project checkpoint. An empty/absent body is valid
// (auto-named, layered, not-default). `merged` is docker-only (cloud snapshots
// are always flattened); the backend ignores it for cloud.
export function parseCheckpointCreate(body: unknown): Parsed<{
  name?: string;
  merged?: boolean;
  setDefault?: boolean;
  replace?: boolean;
}> {
  if (body === undefined || body === null) return { ok: true, value: {} };
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const name = optionalString(body.name, 'name');
  if (!name.ok) return name;
  const merged = optionalBool(body.merged, 'merged');
  if (!merged.ok) return merged;
  const setDefault = optionalBool(body.setDefault, 'setDefault');
  if (!setDefault.ok) return setDefault;
  const replace = optionalBool(body.replace, 'replace');
  if (!replace.ok) return replace;
  return {
    ok: true,
    value: {
      name: name.value,
      merged: merged.value,
      setDefault: setDefault.value,
      replace: replace.value,
    },
  };
}

// ── bot backups ──
// Capture a box into `<project>/.agentbox/bots/<bot>/<stamp>/`. `keep` is a
// number here (a JSON body has real numbers, unlike a CLI flag) and is bounded
// at the boundary rather than left to the resolver, so `keep: 0` — which would
// prune the bundle it just wrote — is refused with its own name attached.
export function parseBoxBackup(body: unknown): Parsed<{
  name?: string;
  keep?: number;
  agent?: string;
  all?: boolean;
}> {
  if (body === undefined || body === null) return { ok: true, value: {} };
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const name = optionalString(body.name, 'name');
  if (!name.ok) return name;
  const agent = optionalString(body.agent, 'agent');
  if (!agent.ok) return agent;
  const keep = optionalNumber(body.keep, 'keep');
  if (!keep.ok) return keep;
  if (keep.value !== undefined && (!Number.isInteger(keep.value) || keep.value < 1)) {
    return { ok: false, message: 'keep must be a positive integer' };
  }
  const all = optionalBool(body.all, 'all');
  if (!all.ok) return all;
  return {
    ok: true,
    value: {
      name: name.value,
      keep: keep.value,
      agent: agent.value,
      all: all.value,
    },
  };
}

// ── restore ──
// Bring a backed-up bot back as a new box. `bot` is the only required field: the
// stamp defaults to whatever `latest` points at, which is the answer a user
// clicking "restore" almost always means.
export function parseRestoreProject(body: unknown): Parsed<RestoreProjectInput> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  if (typeof body.bot !== 'string' || body.bot.trim().length === 0) {
    return { ok: false, message: 'bot is required (string)' };
  }
  const stamp = optionalString(body.stamp, 'stamp');
  if (!stamp.ok) return stamp;
  const name = optionalString(body.name, 'name');
  if (!name.ok) return name;
  const provider = optionalString(body.provider, 'provider');
  if (!provider.ok) return provider;
  const into = optionalString(body.into, 'into');
  if (!into.ok) return into;
  // Absolute-only, for the same reason clone's `into` is: a working directory is
  // client state that does not travel over an API, and the hub daemon's cwd is
  // wherever it happened to be started.
  if (into.value !== undefined && into.value.length > 0 && !into.value.startsWith('/')) {
    return { ok: false, message: 'into must be an absolute path' };
  }
  const force = optionalBool(body.force, 'force');
  if (!force.ok) return force;
  const persistent = optionalBool(body.persistent, 'persistent');
  if (!persistent.ok) return persistent;
  return {
    ok: true,
    value: {
      bot: body.bot.trim(),
      stamp: stamp.value,
      name: name.value,
      provider: provider.value,
      into: into.value,
      force: force.value,
      persistent: persistent.value,
    },
  };
}

// ── prune ──
// Fleet cleanup. Without `provider` (or provider === 'docker'): remove orphan
// docker records/resources (+ project configs with `all`). With a cloud provider
// name: enumerate untracked sandboxes, deleting them when !dryRun.
export function parsePrune(body: unknown): Parsed<{
  all?: boolean;
  dryRun?: boolean;
  provider?: string;
}> {
  if (body === undefined || body === null) return { ok: true, value: {} };
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const all = optionalBool(body.all, 'all');
  if (!all.ok) return all;
  const dryRun = optionalBool(body.dryRun, 'dryRun');
  if (!dryRun.ok) return dryRun;
  const provider = optionalString(body.provider, 'provider');
  if (!provider.ok) return provider;
  return { ok: true, value: { all: all.value, dryRun: dryRun.value, provider: provider.value } };
}

// Read + JSON-parse a request body, tolerating an empty body as {}.
export async function readJson(req: Request): Promise<Parsed<unknown>> {
  const text = await req.text();
  if (text.trim().length === 0) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, message: 'body is not valid JSON' };
  }
}

// Mirrors `isMachineId` in @agentbox/config, kept local for the same bundle reason as PROVIDERS.
const MACHINE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * `requester` on a create: the PC the box is built for. Shape only; the route
 * replaces `machineId` with the caller's verified device when it has one.
 */
/**
 * Mirrors `normalizeProjectSubdir` in @agentbox/config (kept local for the same
 * bundle reason as PROVIDERS); `apps/hub/test/checkpoints-slice.test.ts` holds
 * the two to the same answers.
 */
export function normalizeProjectSubdirLocal(raw: string): string | null {
  const s = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (s.length === 0) return '';
  if (s.length > 512 || raw.startsWith('/') || /[\0-\x1f]/.test(s)) return null;
  const parts = s.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return parts.join('/');
}

/**
 * A project's folder inside its repo, off the wire: optional, relative, no
 * traversal (`normalizeProjectSubdir`). `''` (the repo root) reads as absent.
 */
export function parseProjectSubdir(v: unknown, field: string): Parsed<string | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== 'string') return { ok: false, message: `${field} must be a string` };
  const norm = normalizeProjectSubdirLocal(v);
  if (norm === null) {
    return {
      ok: false,
      message: `${field} must be a relative folder inside the repo (no '..', at most 512 chars)`,
    };
  }
  return { ok: true, value: norm.length > 0 ? norm : undefined };
}

function parseRequester(
  v: unknown,
): Parsed<{ machineId: string; label?: string; folder?: string } | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (!isObject(v)) return { ok: false, message: 'requester must be an object' };
  const { machineId, label, folder } = v;
  if (typeof machineId !== 'string' || !MACHINE_ID_RE.test(machineId)) {
    return { ok: false, message: 'requester.machineId must be a machine id (a lowercase UUID)' };
  }
  if (label !== undefined && (typeof label !== 'string' || label.length > 255)) {
    return { ok: false, message: 'requester.label must be a string (max 255)' };
  }
  if (
    folder !== undefined &&
    (typeof folder !== 'string' || !folder.startsWith('/') || folder.length > 4096)
  ) {
    return { ok: false, message: 'requester.folder must be an absolute path' };
  }
  return {
    ok: true,
    value: {
      machineId,
      ...(typeof label === 'string' && label ? { label } : {}),
      ...(typeof folder === 'string' ? { folder } : {}),
    },
  };
}

/**
 * A repo key as `repoKey()` produces it: `host/path` or `local:<id>:<path>`,
 * no control characters. The hub cannot re-derive one (it never expands the
 * sender's ssh aliases), so it checks the shape and accepts the key as sent.
 */
function isRepoKey(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.length <= 1024 &&
    !/[\u0000-\u001f\u007f]/.test(v) &&
    // `host/path`: no scheme, no user@, no scp `:` (a bracketed IPv6 host may
    // hold colons); a raw remote URL is not a key.
    (v.startsWith('local:') || /^(\[[^\]/\s]+\]|[^/\s@:[\]]+)\/[^/\s]/.test(v))
  );
}

export interface CheckoutReportInput {
  machineId: string;
  label: string;
  entries: { repoKey: string; folder: string; head?: string }[];
  removed: { repoKey: string; folder: string }[];
}

function parseCheckoutRows(
  v: unknown,
  field: string,
): Parsed<{ repoKey: string; folder: string; head?: string }[]> {
  if (v === undefined) return { ok: true, value: [] };
  if (!Array.isArray(v)) return { ok: false, message: `${field} must be an array` };
  if (v.length > 500) return { ok: false, message: `too many ${field} (max 500)` };
  const out: { repoKey: string; folder: string; head?: string }[] = [];
  for (const raw of v) {
    if (!isObject(raw)) return { ok: false, message: `each of ${field} must be an object` };
    const { repoKey, folder, head } = raw;
    if (!isRepoKey(repoKey)) {
      return { ok: false, message: `${field}[].repoKey must be a repo key (host/path or local:…)` };
    }
    if (typeof folder !== 'string' || !folder.startsWith('/') || folder.length > 4096) {
      return { ok: false, message: `${field}[].folder must be an absolute path` };
    }
    const parsedHead = optionalString(head, `${field}[].head`);
    if (!parsedHead.ok) return parsedHead;
    out.push({
      repoKey,
      folder,
      ...(parsedHead.value ? { head: parsedHead.value.slice(0, 255) } : {}),
    });
  }
  return { ok: true, value: out };
}

/**
 * `PUT /checkouts`: one machine's report. A report with no machine id is
 * refused: a hostname alone vouches for nothing (`machineKeyIn`'s rule), and
 * there is no legacy hostname-keyed data to adopt.
 */
export function parseCheckoutReport(body: unknown): Parsed<CheckoutReportInput> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { machineId, label, entries, removed } = body;
  if (typeof machineId !== 'string' || !MACHINE_ID_RE.test(machineId)) {
    return {
      ok: false,
      message: 'machineId is required (a lowercase UUID); a hostname alone is not accepted',
    };
  }
  if (typeof label !== 'string' || label.trim().length === 0 || label.length > 255) {
    return { ok: false, message: 'label is required (the reporting machine’s hostname)' };
  }
  const parsedEntries = parseCheckoutRows(entries, 'entries');
  if (!parsedEntries.ok) return parsedEntries;
  const parsedRemoved = parseCheckoutRows(removed, 'removed');
  if (!parsedRemoved.ok) return parsedRemoved;
  return {
    ok: true,
    value: {
      machineId,
      label,
      entries: parsedEntries.value,
      removed: parsedRemoved.value.map(({ repoKey, folder }) => ({ repoKey, folder })),
    },
  };
}

/** `GET /checkouts?repoKey=&machineId=` filters. */
export function parseCheckoutFilter(
  params: URLSearchParams,
): Parsed<{ repoKey?: string; machineId?: string }> {
  const repoKey = params.get('repoKey') ?? undefined;
  const machineId = params.get('machineId') ?? undefined;
  if (repoKey !== undefined && !isRepoKey(repoKey)) {
    return { ok: false, message: 'repoKey must be a repo key (host/path or local:…)' };
  }
  if (machineId !== undefined && !MACHINE_ID_RE.test(machineId)) {
    return { ok: false, message: 'machineId must be a machine id (a lowercase UUID)' };
  }
  return {
    ok: true,
    value: { ...(repoKey ? { repoKey } : {}), ...(machineId ? { machineId } : {}) },
  };
}

/**
 * The folders are the CLIENT's: it scans them and posts the facts, so a hub that
 * holds no checkout (a control box) registers the same workspace. Nothing here
 * touches the filesystem.
 */
/** A manager id as the store mints it: 16 lowercase hex. */
export const MANAGER_ID_RE = /^[0-9a-f]{16}$/;

export function isManagerId(v: unknown): v is string {
  return typeof v === 'string' && MANAGER_ID_RE.test(v);
}

function optionalManagerId(v: unknown, field: string): Parsed<string | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (!isManagerId(v)) return { ok: false, message: `${field} must be a manager id (16 hex)` };
  return { ok: true, value: v };
}

/**
 * The committer-identity field rule (`gitIdentityFieldProblem` in
 * `@agentbox/core`), restated for the browser like {@link ACCOUNT_ID_RE};
 * `git-identity.test.ts` pins the two together.
 */
export function gitIdentityFieldProblem(value: unknown, field: string): string | null {
  if (typeof value !== 'string') return `${field} must be a string`;
  if (value.trim().length === 0) return `${field} must not be empty`;
  if (value.length > 256) return `${field} is too long (max 256 characters)`;
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return `${field} must not contain newlines or control characters`;
  }
  return null;
}

/**
 * The account-id rule (`accountIdProblem` in `@agentbox/core`), restated:
 * this module is also bundled into the BROWSER (the create modal imports it),
 * and `@agentbox/core`'s entry pulls in node builtins. `accounts-backend.test.ts`
 * pins the two together.
 */
export const ACCOUNT_ID_RE = /^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/;

/**
 * The name a NEW account gets for a typed one (`normalizeAccountName` in
 * `@agentbox/core`, restated for the browser like {@link ACCOUNT_ID_RE}):
 * lowercased, runs of spaces or `-` turned into `_`; null when it still isn't
 * a name.
 */
export function newAccountName(typed: string): string | null {
  const name = typed
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return /^[a-z0-9](?:[a-z0-9_]{0,30}[a-z0-9])?$/.test(name) ? name : null;
}

// ── checkpoint store queries (GET|DELETE /checkpoints, PUT /checkpoints/default) ──

const CHECKPOINT_PROVIDER_RE = /^[a-z][a-z0-9-]{0,39}$/;
const CHECKPOINT_SEGMENT_RE = /^[0-9a-f]{16}-[a-z0-9_]{1,32}$/;

/** A checkpoint name as a path segment of the store: no separators, no `.`/`..`. */
function isCheckpointName(v: string): boolean {
  return v.length > 0 && v.length <= 200 && !/[/\\\0]/.test(v) && v !== '.' && v !== '..';
}

export interface CheckpointScopeQuery {
  project?: string;
  repo?: string;
  subdir?: string;
  segment?: string;
}

/**
 * Which store a checkpoint query names: `project` (an absolute project root on
 * the hub's machine), `repo` (+ `subdir`: the checkpoints of boxes the hub's
 * worker built from that repo), or `segment` (an unmatched `-g` group; DELETE
 * only). Exactly one.
 */
export function parseCheckpointScopeQuery(
  params: URLSearchParams,
  opts: { allowSegment: boolean },
): Parsed<CheckpointScopeQuery> {
  const project = params.get('project') ?? undefined;
  const repo = params.get('repo') ?? undefined;
  const segment = params.get('segment') ?? undefined;
  const given = [project, repo, opts.allowSegment ? segment : undefined].filter(
    (v) => v !== undefined && v.length > 0,
  );
  if (given.length !== 1) {
    return {
      ok: false,
      message: opts.allowSegment
        ? 'send exactly one of project (an absolute project root), repo (a repo URL) or segment'
        : 'send exactly one of project (an absolute project root) or repo (a repo URL)',
    };
  }
  if (repo !== undefined && repo.length > 1024) {
    return { ok: false, message: 'repo too long (max 1024 chars)' };
  }
  if (segment && !CHECKPOINT_SEGMENT_RE.test(segment)) {
    return { ok: false, message: 'segment must be a checkpoint store segment (<hash>-<name>)' };
  }
  const sub = parseProjectSubdir(params.get('subdir') ?? undefined, 'subdir');
  if (!sub.ok) return sub;
  if (sub.value && !repo) return { ok: false, message: 'subdir is only valid with repo' };
  return {
    ok: true,
    value: {
      ...(project ? { project } : {}),
      ...(repo ? { repo } : {}),
      ...(sub.value ? { subdir: sub.value } : {}),
      ...(segment && opts.allowSegment ? { segment } : {}),
    },
  };
}

export function parseCheckpointRef(v: string | null | undefined): Parsed<string> {
  if (!v) return { ok: false, message: 'ref is required (the checkpoint name)' };
  if (!isCheckpointName(v)) return { ok: false, message: 'ref is not a checkpoint name' };
  return { ok: true, value: v };
}

export function parseCheckpointProvider(v: string | null | undefined): Parsed<string | undefined> {
  if (v === undefined || v === null || v === '') return { ok: true, value: undefined };
  if (!CHECKPOINT_PROVIDER_RE.test(v))
    return { ok: false, message: 'provider is not a provider name' };
  return { ok: true, value: v };
}

/** Body of PUT /checkpoints/default: `{repo, subdir?, provider, ref: string | null}`. */
export function parseCheckpointDefault(body: unknown): Parsed<{
  repo: string;
  subdir?: string;
  provider: string;
  ref: string | null;
}> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { repo, subdir, provider, ref } = body;
  if (typeof repo !== 'string' || repo.length === 0 || repo.length > 1024) {
    return { ok: false, message: 'repo is required (a repo URL, max 1024 chars)' };
  }
  if (typeof provider !== 'string' || !CHECKPOINT_PROVIDER_RE.test(provider)) {
    return { ok: false, message: 'provider is required (a provider name)' };
  }
  if (provider === 'docker') {
    return { ok: false, message: 'docker checkpoints are not stored by repo' };
  }
  if (ref !== null && (typeof ref !== 'string' || !isCheckpointName(ref))) {
    return { ok: false, message: 'ref must be a checkpoint name, or null to clear the default' };
  }
  const sub = parseProjectSubdir(subdir, 'subdir');
  if (!sub.ok) return sub;
  return {
    ok: true,
    value: {
      repo,
      ...(sub.value ? { subdir: sub.value } : {}),
      provider,
      ref: ref as string | null,
    },
  };
}
