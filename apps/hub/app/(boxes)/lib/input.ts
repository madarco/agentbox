// What a boxes or jobs body must look like, in the words (and with the `details`)
// clients have always been answered. The contract documents these shapes
// (packages/hub-api/src/boxes.ts); the handlers check them here. No
// `@agentbox/*` import but the contract's pure helpers: the create modal bundles
// this file for the browser.
import { normalizeProjectSubdirLocal } from '@agentbox/hub-api/helpers';
import type {
  CloneBoxInput,
  CreateBoxInput,
  CreateBoxOpts,
  CreateRepoInput,
} from '@/lib/boxes/backend-types';
import { isMultiRepoProjectId } from '../../(projects)/lib/multi-repo-id';

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string; details?: unknown };

// 'none' = create the box without starting an agent (like `agentbox create`).
// The agents built into this release, and the DEFAULT accept-list — callers that
// can reach the registry (the route, via the `__AGENTBOX_HUB_SYSTEM` seam) pass
// their own so an agent registered by `agentbox agent add` is creatable too.
// Hardcoded for the same reason PROVIDERS below is: importing @agentbox/* here
// would pull it into the Next bundle.
export const AGENTS = ['claude', 'codex', 'opencode', 'pi', 'antigravity', 'none'] as const;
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
  'vz',
  'vz-macos',
  'vz-omarchy',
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

/**
 * `allowedAgents` is the accept-list for the `agent` field. It defaults to the
 * built-ins so this stays a pure, import-free function (and so the plane path,
 * which has no registry, keeps today's behaviour); the boxes route passes the
 * live registry ids, which is what lets a plugin agent be created at all.
 */
export function parseCreateBox(
  body: unknown,
  allowedAgents: readonly string[] = AGENTS,
): Parsed<CreateBoxInput> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { projectId, repoUrl, repos, agent, provider, name, prompt, fromBranch, setupWizard } =
    body;
  const { agentArgs, startAgent, foreground, opts, managerId, repoKey, requester } = body;
  const { repoUrlAsWritten, projectSubdir, config, ownerUserId, ownerEmail } = body;
  // Exactly one of projectId / repoUrl / repos: projectId → a registered project
  // on the hub's machine (local file queue) or a multi-repo project; repoUrl →
  // the origin the control-plane worker clones (no local checkout); repos →
  // several repos it clones. `repos` may also narrow a multi-repo projectId.
  const hasProject = typeof projectId === 'string' && projectId.length > 0;
  const hasRepo = typeof repoUrl === 'string' && repoUrl.length > 0;
  const rp = parseCreateRepos(repos);
  if (!rp.ok) return rp;
  const hasRepos = rp.value !== undefined;
  if (!hasProject && !hasRepo && !hasRepos) {
    return { ok: false, message: 'one of projectId, repoUrl or repos is required' };
  }
  if (hasRepo && hasRepos) {
    return { ok: false, message: 'send exactly one of repoUrl or repos, not both' };
  }
  if (config !== undefined && (typeof config !== 'string' || !hasRepos)) {
    return { ok: false, message: 'config is a string, sent with repos' };
  }
  // With a project, `repos` picks some of ITS repos; a repo project has one.
  if (hasProject && hasRepos && !isMultiRepoProjectId(projectId as string)) {
    return {
      ok: false,
      message: 'repos with a projectId narrows a multi-repo project; send repos alone otherwise',
    };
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
  const owner = optionalString(ownerUserId, 'ownerUserId');
  if (!owner.ok) return owner;
  if (owner.value !== undefined && (owner.value.length === 0 || owner.value.length > 128)) {
    return { ok: false, message: 'ownerUserId must be a user id (1-128 chars)' };
  }
  const email = optionalString(ownerEmail, 'ownerEmail');
  if (!email.ok) return email;
  if (email.value !== undefined && (!email.value.includes('@') || email.value.length > 320)) {
    return { ok: false, message: 'ownerEmail must be an email address' };
  }
  if (owner.value && email.value) {
    return { ok: false, message: 'name the owner once: ownerUserId or ownerEmail' };
  }
  return {
    ok: true,
    value: {
      // Whose box it is; checked against the organization by the procedure.
      ...(owner.value ? { ownerUserId: owner.value } : {}),
      ...(email.value ? { ownerEmail: email.value } : {}),
      // The PC a repo (or a several-repo set) is built for: the worker maps its
      // account names (--account) through this machine's imported accounts.
      ...(req.value && (hasRepo || hasRepos) ? { requester: req.value } : {}),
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
      ...(rp.value ? { repos: rp.value } : {}),
      ...(typeof config === 'string' ? { config } : {}),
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

/** A ref a clone may check out: no option-looking or `..` names (git would refuse most anyway). */
const REPO_BASE_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/+-]{1,255}$/;

/**
 * The shape of `repos` (multi-repo plan §4.3). The URLs, folders and primary
 * are checked by the backend against the project, with the same rules as a
 * project's repo list; this only guards the wire shape.
 */
function parseCreateRepos(v: unknown): Parsed<CreateRepoInput[] | undefined> {
  if (v === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(v) || v.length === 0 || v.length > 32) {
    return { ok: false, message: 'repos must be an array of 1 to 32 repos' };
  }
  const out: CreateRepoInput[] = [];
  for (const [i, r] of v.entries()) {
    const at = `repos[${String(i)}]`;
    if (!isObject(r)) return { ok: false, message: `${at} must be an object` };
    if (typeof r.url !== 'string' || !r.url.trim()) {
      return { ok: false, message: `${at}.url must be a git URL` };
    }
    const path = optionalString(r.path, `${at}.path`);
    if (!path.ok) return path;
    const base = optionalString(r.base, `${at}.base`);
    if (!base.ok) return base;
    if (base.value !== undefined && !REPO_BASE_RE.test(base.value)) {
      return { ok: false, message: `${at}.base must be a branch or tag name` };
    }
    const primary = optionalBool(r.primary, `${at}.primary`);
    if (!primary.ok) return primary;
    out.push({
      url: r.url.trim(),
      ...(path.value?.trim() ? { path: path.value.trim() } : {}),
      ...(base.value ? { base: base.value } : {}),
      ...(primary.value ? { primary: true } : {}),
    });
  }
  return { ok: true, value: out };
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
    'remoteControl',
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
  if (v.localRepos !== undefined) {
    const lr = parseLocalRepos(v.localRepos);
    if (!lr.ok) return lr;
    out.localRepos = lr.value;
  }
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
  // Library MCP server selection (`--mcp`, `--skip-mcp`, `--no-mcp`).
  if (v.mcp !== undefined) {
    if (!isObject(v.mcp)) return { ok: false, message: 'opts.mcp must be a JSON object' };
    const m = v.mcp;
    const mcp: NonNullable<CreateBoxOpts['mcp']> = {};
    if (m.none !== undefined) {
      if (typeof m.none !== 'boolean')
        return { ok: false, message: 'opts.mcp.none must be a boolean' };
      if (m.none) mcp.none = true;
    }
    for (const key of ['include', 'exclude'] as const) {
      const list = optionalStringArray(m[key], `opts.mcp.${key}`);
      if (!list.ok) return list;
      if (list.value !== undefined) {
        const bad = list.value.find((n) => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(n));
        if (bad !== undefined)
          return { ok: false, message: `opts.mcp.${key}: invalid MCP server name '${bad}'` };
        mcp[key] = list.value;
      }
    }
    out.mcp = mcp;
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

export function parseLoginCode(body: unknown): Parsed<{ code: string }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { code } = body;
  if (typeof code !== 'string' || code.trim().length === 0) {
    return { ok: false, message: 'code is required (non-empty string)' };
  }
  return { ok: true, value: { code: code.trim() } };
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

const LOCAL_REPO_PATH_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/**
 * `opts.localRepos`: the repos the submitting PC resolved. Shape only; the
 * worker checks each folder is a checkout before it uses one. A root entry
 * (`path: ''`) can only come first, and a clone must name its URL.
 */
export function parseLocalRepos(v: unknown): Parsed<NonNullable<CreateBoxOpts['localRepos']>> {
  if (!Array.isArray(v)) return { ok: false, message: 'opts.localRepos must be an array' };
  const out: NonNullable<CreateBoxOpts['localRepos']> = [];
  const paths = new Set<string>();
  for (const [i, item] of v.entries()) {
    const where = `opts.localRepos[${String(i)}]`;
    if (!isObject(item)) return { ok: false, message: `${where} must be an object` };
    const { path, folder, url, base, from, untrusted } = item;
    if (untrusted !== undefined && typeof untrusted !== 'boolean') {
      return { ok: false, message: `${where}.untrusted must be a boolean` };
    }
    if (typeof path !== 'string' || (path !== '' && !LOCAL_REPO_PATH_RE.test(path))) {
      return { ok: false, message: `${where}.path must be '' or one folder name` };
    }
    if (path === '' && i !== 0) {
      return { ok: false, message: `${where}: the root repo can only be the first entry` };
    }
    if (paths.has(path)) return { ok: false, message: `${where}.path '${path}' is repeated` };
    paths.add(path);
    if (from !== 'folder' && from !== 'checkout' && from !== 'clone') {
      return { ok: false, message: `${where}.from must be one of folder, checkout, clone` };
    }
    if (folder !== undefined && (typeof folder !== 'string' || !folder.startsWith('/'))) {
      return { ok: false, message: `${where}.folder must be an absolute path` };
    }
    if (url !== undefined && (typeof url !== 'string' || url.trim().length === 0)) {
      return { ok: false, message: `${where}.url must be a non-empty string` };
    }
    if (
      base !== undefined &&
      (typeof base !== 'string' || !/^[^\s~^:?*[\\-][^\s~^:?*[\\]*$/.test(base))
    ) {
      return { ok: false, message: `${where}.base must be a branch name` };
    }
    if (folder === undefined && (from !== 'clone' || url === undefined)) {
      return { ok: false, message: `${where}: a repo with no folder must be a clone with a url` };
    }
    out.push({
      path,
      from,
      ...(typeof folder === 'string' ? { folder } : {}),
      ...(typeof url === 'string' ? { url: url.trim() } : {}),
      ...(typeof base === 'string' ? { base } : {}),
      ...(untrusted === true ? { untrusted: true } : {}),
    });
  }
  return { ok: true, value: out };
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

/** The optional `repo` every git op takes; spread only when set, so a body without it parses as before. */
function gitRepo(body: Record<string, unknown>): Parsed<{ repo?: string }> {
  const repo = optionalString(body.repo, 'repo');
  if (!repo.ok) return repo;
  return { ok: true, value: repo.value !== undefined ? { repo: repo.value } : {} };
}

export function parseGitCheckout(
  body: unknown,
): Parsed<{ branch: string; args?: string[]; repo?: string }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { branch } = body;
  if (typeof branch !== 'string' || branch.trim().length === 0) {
    return { ok: false, message: 'branch is required (non-empty string)' };
  }
  const args = optionalStringArray(body.args, 'args');
  if (!args.ok) return args;
  const repo = gitRepo(body);
  if (!repo.ok) return repo;
  return { ok: true, value: { branch, args: args.value, ...repo.value } };
}

export function parseGitBranch(
  body: unknown,
): Parsed<{ name: string; from?: string; repo?: string }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { name, from } = body;
  if (typeof name !== 'string' || name.trim().length === 0) {
    return { ok: false, message: 'name is required (non-empty string)' };
  }
  const f = optionalString(from, 'from');
  if (!f.ok) return f;
  const repo = gitRepo(body);
  if (!repo.ok) return repo;
  return { ok: true, value: { name, from: f.value, ...repo.value } };
}

export function parseGitPush(
  body: unknown,
): Parsed<{ remote?: string; force?: boolean; args?: string[]; repo?: string }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const remote = optionalString(body.remote, 'remote');
  if (!remote.ok) return remote;
  const force = optionalBool(body.force, 'force');
  if (!force.ok) return force;
  const args = optionalStringArray(body.args, 'args');
  if (!args.ok) return args;
  const repo = gitRepo(body);
  if (!repo.ok) return repo;
  return {
    ok: true,
    value: { remote: remote.value, force: force.value, args: args.value, ...repo.value },
  };
}

export function parseGitPull(
  body: unknown,
): Parsed<{ remote?: string; ffOnly?: boolean; args?: string[]; repo?: string; branch?: string }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const remote = optionalString(body.remote, 'remote');
  if (!remote.ok) return remote;
  const ffOnly = optionalBool(body.ffOnly, 'ffOnly');
  if (!ffOnly.ok) return ffOnly;
  const args = optionalStringArray(body.args, 'args');
  if (!args.ok) return args;
  const repo = gitRepo(body);
  if (!repo.ok) return repo;
  const branch = optionalString(body.branch, 'branch');
  if (!branch.ok) return branch;
  return {
    ok: true,
    value: {
      remote: remote.value,
      ffOnly: ffOnly.value,
      args: args.value,
      ...repo.value,
      ...(branch.value?.trim() ? { branch: branch.value.trim() } : {}),
    },
  };
}

export function parseGitPushHost(
  body: unknown,
): Parsed<{ as?: string; force?: boolean; args?: string[]; repo?: string }> {
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const as = optionalString(body.as, 'as');
  if (!as.ok) return as;
  const force = optionalBool(body.force, 'force');
  if (!force.ok) return force;
  const args = optionalStringArray(body.args, 'args');
  if (!args.ok) return args;
  const repo = gitRepo(body);
  if (!repo.ok) return repo;
  return {
    ok: true,
    value: { as: as.value, force: force.value, args: args.value, ...repo.value },
  };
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

// Mirrors `isMachineId` in @agentbox/config, kept local for the same bundle reason as PROVIDERS.
const MACHINE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

/**
 * `requester` on a create: the PC the box is built for. Shape only; the route
 * replaces `machineId` with the caller's verified device when it has one.
 */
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

/** A checkpoint name as a path segment of the store: no separators, no `.`/`..`. */
function isCheckpointName(v: string): boolean {
  return v.length > 0 && v.length <= 200 && !/[/\\\0]/.test(v) && v !== '.' && v !== '..';
}
