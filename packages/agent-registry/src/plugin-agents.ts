/**
 * Externally-installed agents — the dynamic half of the registry.
 *
 * The design is the provider one, deliberately: `agentbox agent add <package>`
 * loads the package once, validates the `AgentSyncSpec` it exports, and
 * SNAPSHOTS that spec into `~/.agentbox/agents.json`. Every consumer afterwards
 * reads the snapshot — synchronously, offline, without importing the package —
 * exactly as `resolveProviderDescriptor` reads `plugins.json`.
 *
 * Snapshotting costs nothing here because `AgentSyncSpec` is ALREADY pure JSON.
 * That was not an accident: the spec is shipped into a box whose `agentbox-ctl`
 * may predate the agent (over the `agents.list` RPC), so it has never been
 * allowed to hold a function. The same property that lets a spec cross into a
 * box lets it be written to a file and read back.
 *
 * This file is DATA only. Loading a plugin agent's behavior (its
 * `AgentSyncModule`) is a separate, lazy `import()` of `resolvedEntry` — and
 * that variable specifier is precisely why a plugin agent never enters the
 * workspace dependency graph, and so is structurally exempt from the package
 * cycle the built-in split exists to avoid.
 */

import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { AGENTS_FILE } from '@agentbox/config';
import { BUILTIN_AGENT_SPECS } from './specs/_builtins.js';
import {
  ACCOUNT_NAME_INFIX,
  ACCOUNTS_CUSTODY_SEGMENT,
  LLM_ACCOUNT_KINDS,
  agentIdProblem,
  type AgentSyncSpec,
} from '@agentbox/core';

/**
 * Re-exported, not declared: the path also has to be reachable from
 * `@agentbox/config`, which generates a config key per declared agent setting
 * and cannot import this package (it is the leaf this one depends on). One
 * spelling, in the leaf.
 */
export { AGENTS_FILE };

/** Agent-plugin API versions this build accepts. */
export const SUPPORTED_AGENT_API_VERSIONS: readonly number[] = [1];

export function isSupportedAgentApiVersion(v: number): boolean {
  return SUPPORTED_AGENT_API_VERSIONS.includes(v);
}

export interface AgentPluginRecord {
  /** Package name as installed. */
  packageName: string;
  /** Absolute path to the package's resolved entry module, recorded at add time. */
  resolvedEntry: string;
  /** Package version at add time (informational). */
  version: string;
  /**
   * The spec rows this package contributes, keyed by agent id. This is the
   * snapshot — it is what every reader resolves against, so no consumer ever
   * has to `import()` the package just to learn that an agent exists.
   */
  specs: Record<string, AgentSyncSpec>;
  /** The agent API version the package declared (compat gate). */
  apiVersion: number;
  /** ISO timestamp the package was added. */
  addedAt: string;
}

export interface AgentsFile {
  version: 1;
  agents: AgentPluginRecord[];
}

export const AGENTS_FILE_VERSION = 1;

const EMPTY: AgentsFile = { version: AGENTS_FILE_VERSION, agents: [] };

/**
 * Every field an `AgentSyncSpec` cannot work without. Checked at ADD time so a
 * malformed package is refused once, at the moment someone can fix it — rather
 * than at box-create time, which is both far away and much worse.
 */
const REQUIRED_SPEC_FIELDS = [
  'id',
  'aliases',
  'sessionName',
  'binary',
  'install',
  'dockerVolume',
  'staticPaths',
  // NOT `credential`: an agent may declare it has none (openclaw generates its
  // gateway token inside the box and there is nothing on the host to sync). A
  // credential that IS present is still shape-checked — see `credentialProblem`.
  'forwardedEnvKeys',
  'boxRunEnv',
  'caps',
] as const;

const RECIPE_KINDS = ['npm', 'script', 'exec'] as const;
const RUN_AS = ['root', 'box-user'] as const;

/**
 * The fields whose SHAPE — not just presence — is worth checking.
 *
 * Presence alone is not enough, and that is not hypothetical: an `install` of
 * `{ kind: 'none' }` passed a presence check and then threw at bake time, where
 * the author is long gone and the message is about `recipe.kind` being
 * undefined. The whole point of validating at `agent add` is to fail at the one
 * moment someone can still fix the package, so anything with a load-bearing
 * shape gets checked here.
 */
function installProblem(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return '`install` must be an object';
  const install = raw as Record<string, unknown>;
  const recipe = install.recipe as Record<string, unknown> | undefined;
  if (recipe === undefined || typeof recipe !== 'object' || recipe === null) {
    return '`install.recipe` is required (`{ kind: "npm" | "script" | "exec", … }`)';
  }
  const kind = recipe.kind;
  if (typeof kind !== 'string' || !(RECIPE_KINDS as readonly string[]).includes(kind)) {
    return `\`install.recipe.kind\` must be one of ${RECIPE_KINDS.join(', ')}`;
  }
  if (kind === 'npm' && typeof recipe.package !== 'string') {
    return '`install.recipe.package` is required for the npm recipe';
  }
  if (kind === 'script' && typeof recipe.url !== 'string') {
    return '`install.recipe.url` is required for the script recipe';
  }
  if (kind === 'exec' && typeof recipe.script !== 'string') {
    return '`install.recipe.script` is required for the exec recipe';
  }
  // Not cosmetic: an installer that drops a binary in the INVOKING user's
  // ~/.local/bin puts it in /root when run as root, and the box user never
  // sees it.
  if (typeof install.runAs !== 'string' || !(RUN_AS as readonly string[]).includes(install.runAs)) {
    return `\`install.runAs\` must be one of ${RUN_AS.join(', ')}`;
  }
  return null;
}

function credentialProblem(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return '`credential` must be an object';
  const cred = raw as Record<string, unknown>;
  // Absolute, like `boxDir` and `hostBackup`. The credential push derives the
  // directory with `slice(0, lastIndexOf('/'))`, so a relative `auth.json`
  // yields an empty dir, `mkdir -p ''`, and a copy that never lands.
  if (typeof cred.boxAbsPath !== 'string' || !cred.boxAbsPath.startsWith('/')) {
    return '`credential.boxAbsPath` must be an absolute in-box path';
  }
  // Custody keys the credential by `agents/<id>/<boxRelPath>`, and named LLM
  // accounts nest under `agents/<id>/accounts/`. So the relative path must stay
  // inside the agent's dir and must not start in the accounts segment, or the
  // default credential would collide with (or BE) a named account's.
  const rel = cred.boxRelPath;
  if (
    typeof rel !== 'string' ||
    rel.length === 0 ||
    rel.startsWith('/') ||
    rel.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    return '`credential.boxRelPath` must be a relative path with no empty, `.` or `..` segments';
  }
  if (rel.split('/')[0] === ACCOUNTS_CUSTODY_SEGMENT) {
    return `\`credential.boxRelPath\` must not start with '${ACCOUNTS_CUSTODY_SEGMENT}/' (reserved for named accounts)`;
  }
  // A named account's cloud subpath is `<base>-acct-<id>/`; a base already
  // carrying the infix could be another agent's account subpath.
  if (typeof cred.cloudSubpath === 'string' && cred.cloudSubpath.includes(ACCOUNT_NAME_INFIX)) {
    return `\`credential.cloudSubpath\` must not contain '${ACCOUNT_NAME_INFIX}' (reserved for named accounts)`;
  }
  // The credential fan-out WRITES here when a box logs in. An empty or relative
  // path drops a temp file in whatever directory the CLI was run from and loses
  // the login silently.
  if (typeof cred.hostBackup !== 'string' || !cred.hostBackup.startsWith('/')) {
    return '`credential.hostBackup` must be an absolute host path (the fan-out writes to it)';
  }
  // A SUB-DIR of the shared cloud credentials volume, so it must end in `/`.
  // Every built-in uses `<id>/`; a filename here mounts the volume subpath at
  // the wrong depth, and nothing downstream notices.
  if (typeof cred.cloudSubpath !== 'string' || !cred.cloudSubpath.endsWith('/')) {
    return '`credential.cloudSubpath` must be a sub-directory, ending in `/` (e.g. `myagent/`)';
  }
  // A shape ctl does not recognise is DROPPED on arrival, and if that empties
  // the watch list ctl falls back to the list baked into its image — which a
  // plugin agent can never be in. The result is no credential watch at all, with
  // nothing logged about this agent. Refuse it here, where there is a person to
  // tell.
  if (cred.realShape !== 'claude-oauth' && cred.realShape !== 'nonempty-json') {
    return "`credential.realShape` must be 'claude-oauth' or 'nonempty-json'";
  }
  // Optional, but a malformed one silently disables newest-wins ordering, which
  // for a rotating token means an older blob can overwrite a newer one.
  const fresh = (cred as { freshness?: unknown }).freshness;
  if (fresh !== undefined) {
    const path = (fresh as { jsonPath?: unknown }).jsonPath;
    if (
      !Array.isArray(path) ||
      path.length === 0 ||
      path.some((k) => typeof k !== 'string' || k.length === 0)
    ) {
      return '`credential.freshness.jsonPath` must be a non-empty array of property names';
    }
  }
  return null;
}

/**
 * `accountKinds` is optional; when present it must name known kinds, once each.
 * A `login` account's secret is the agent's credential file, so `login` without
 * a `credential` would give every login a secret path nothing reads.
 */
export function accountKindsProblem(raw: unknown, hasCredential: boolean): string | null {
  if (!Array.isArray(raw)) return '`accountKinds` must be an array';
  const seen = new Set<string>();
  for (const kind of raw as unknown[]) {
    if (typeof kind !== 'string' || !(LLM_ACCOUNT_KINDS as readonly string[]).includes(kind)) {
      return `\`accountKinds\` entries must be one of ${LLM_ACCOUNT_KINDS.join(', ')}`;
    }
    if (seen.has(kind)) return `\`accountKinds\` lists '${kind}' twice`;
    seen.add(kind);
  }
  if (seen.has('login') && !hasCredential) {
    return "`accountKinds` includes 'login' but the agent declares no `credential`";
  }
  return null;
}

const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

/**
 * `accountEnv` names the env var each PASTED kind authenticates through. Every
 * pasted kind in `accountKinds` needs one (otherwise a box on that account
 * would have no way to receive its token), and no other kind may appear.
 */
export function accountEnvProblem(rawEnv: unknown, rawKinds: unknown): string | null {
  const kinds = Array.isArray(rawKinds) ? (rawKinds as unknown[]) : [];
  const pasted = kinds.filter((k) => k === 'api-key' || k === 'setup-token') as string[];
  if (rawEnv === undefined) {
    return pasted.length > 0
      ? `\`accountEnv\` must name an env var for ${pasted.map((k) => `'${k}'`).join(', ')}`
      : null;
  }
  if (rawEnv === null || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) {
    return '`accountEnv` must be an object of `{ kind: ENV_VAR }`';
  }
  const env = rawEnv as Record<string, unknown>;
  for (const [kind, name] of Object.entries(env)) {
    if (!pasted.includes(kind)) {
      return `\`accountEnv\` names '${kind}', which is not a pasted kind in \`accountKinds\``;
    }
    if (typeof name !== 'string' || !ENV_NAME_RE.test(name)) {
      return `\`accountEnv.${kind}\` must be an env var name (UPPER_SNAKE)`;
    }
  }
  const missing = pasted.filter((k) => env[k] === undefined);
  if (missing.length > 0) {
    return `\`accountEnv\` must name an env var for ${missing.map((k) => `'${k}'`).join(', ')}`;
  }
  return null;
}

const HOSTNAME_RE =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * `llmHosts` are exact lowercase hostnames: the hub's proxy allowlist is built
 * from them, so a wildcard or a host:port would widen it beyond what the agent
 * declared.
 */
export function llmHostsProblem(raw: unknown): string | null {
  if (!Array.isArray(raw)) return '`llmHosts` must be an array of hostnames';
  for (const h of raw as unknown[]) {
    if (typeof h !== 'string' || !HOSTNAME_RE.test(h)) {
      return `\`llmHosts\` entries must be plain lowercase hostnames (got ${JSON.stringify(h)})`;
    }
  }
  return null;
}

function cloneProblem(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return '`clone` must be an object';
  const clone = raw as Record<string, unknown>;
  for (const key of ['drop', 'render'] as const) {
    const list = clone[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.some((v) => typeof v !== 'string' || v.length === 0)) {
      return `\`clone.${key}\` must be an array of non-empty workspace-relative paths`;
    }
    // Root-anchored and workspace-relative. An absolute path would be compared
    // against a relative listing and silently match nothing; a `..` would name
    // a file outside the workspace, which the clone has no business rewriting.
    for (const rel of list as string[]) {
      if (rel.startsWith('/') || rel.split('/').includes('..')) {
        return `\`clone.${key}\` entries must be workspace-relative, without '..' (got "${rel}")`;
      }
    }
  }
  const perBox = clone.perBoxCarry;
  if (perBox !== undefined) {
    if (!Array.isArray(perBox)) return '`clone.perBoxCarry` must be an array';
    for (const [i, entry] of perBox.entries()) {
      if (entry === null || typeof entry !== 'object') {
        return `\`clone.perBoxCarry[${i}]\` must be an object`;
      }
      const item = entry as Record<string, unknown>;
      // Absolute or `~/`: resolution happens with no project dir in scope, so a
      // relative source has nothing to resolve against and would be refused at
      // create time — after a box has been built. Catch it at `agent add`.
      if (
        typeof item.src !== 'string' ||
        !(item.src.startsWith('/') || item.src.startsWith('~/'))
      ) {
        return `\`clone.perBoxCarry[${i}].src\` must be an absolute host path or start with '~/'`;
      }
      if (
        typeof item.dest !== 'string' ||
        !(item.dest.startsWith('/') || item.dest.startsWith('~/'))
      ) {
        return `\`clone.perBoxCarry[${i}].dest\` must be an absolute in-box path or start with '~/'`;
      }
      if (item.mode !== undefined && typeof item.mode !== 'number') {
        return `\`clone.perBoxCarry[${i}].mode\` must be a number (e.g. 0o600)`;
      }
    }
  }
  return null;
}

function staticPathsProblem(raw: unknown): string | null {
  if (!Array.isArray(raw)) return '`staticPaths` must be an array';
  for (const [i, entry] of raw.entries()) {
    if (entry === null || typeof entry !== 'object')
      return `\`staticPaths[${i}]\` must be an object`;
    const path = entry as Record<string, unknown>;
    // NON-EMPTY, and every segment non-empty. Staging does
    // `join(homedir(), ...hostHomeRel)`, so `[]` and `['']` both resolve to the
    // user's HOME — and cloud staging would then rsync their entire home tree
    // into a snapshot that every box made from it shares.
    if (
      !Array.isArray(path.hostHomeRel) ||
      path.hostHomeRel.length === 0 ||
      path.hostHomeRel.some((seg) => typeof seg !== 'string' || seg.length === 0)
    ) {
      return `\`staticPaths[${i}].hostHomeRel\` must be a non-empty array of non-empty path segments`;
    }
    if (typeof path.boxDir !== 'string' || !path.boxDir.startsWith('/')) {
      return `\`staticPaths[${i}].boxDir\` must be an absolute in-box path`;
    }
  }
  return null;
}

// The value lands on the agent's command line ahead of the user's prompt, so it
// has to be one flag token; anything else would be read as the prompt or a path.
/**
 * A `modelAuth` source may not borrow a login whose owner refuses to lend it
 * (`credential.borrowable: false`, antigravity's Google login). The runtime
 * refuses it too (`resolveModelAuthSources`); this says so at `agent add`.
 */
export function modelAuthProblem(raw: unknown): string | null {
  if (raw === undefined) return null;
  const sources = (raw as { sources?: unknown } | null)?.sources;
  if (!Array.isArray(sources)) return '`modelAuth.sources` must be an array';
  for (const src of sources) {
    const s = src as { kind?: unknown; agent?: unknown } | null;
    if (s?.kind !== 'agent' || typeof s.agent !== 'string') continue;
    const lender = BUILTIN_AGENT_SPECS.find(
      (b) => b.id === s.agent || b.aliases.includes(s.agent as string),
    );
    if (lender?.credential?.borrowable === false) {
      return `\`modelAuth\` cannot borrow the ${lender.id} login: ${lender.id} does not lend it to other agents`;
    }
  }
  return null;
}

function seedPromptFlagProblem(v: unknown): string | null {
  if (v === undefined) return null;
  return typeof v === 'string' && /^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(v)
    ? null
    : '`seedPromptFlag` must be a single flag such as `--prompt`';
}

/** Why a spec was rejected, or null when it is usable. */
export function agentSpecProblem(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return 'not an object';
  const spec = raw as Record<string, unknown>;
  const missing = REQUIRED_SPEC_FIELDS.filter((f) => spec[f] === undefined);
  if (missing.length > 0) return `missing required field(s): ${missing.join(', ')}`;
  if (typeof spec.id !== 'string' || spec.id.length === 0) return '`id` must be a non-empty string';
  // The id is spliced into host paths (`~/.agentbox/credentials/<id>/`), custody
  // paths and volume names, so it has to be path-safe.
  const idProblem = agentIdProblem(spec.id);
  if (idProblem) return idProblem;
  // Same reason as `cloudSubpath`: a named account's volume is `<base>-acct-<id>`.
  if (typeof spec.dockerVolume === 'string' && spec.dockerVolume.includes(ACCOUNT_NAME_INFIX)) {
    return `\`dockerVolume\` must not contain '${ACCOUNT_NAME_INFIX}' (reserved for named accounts)`;
  }
  if (!Array.isArray(spec.aliases)) return '`aliases` must be an array';
  const shape =
    installProblem(spec.install) ??
    // Optional field: absent is a legitimate declaration, malformed is not.
    (spec.credential === undefined ? null : credentialProblem(spec.credential)) ??
    (spec.clone === undefined ? null : cloneProblem(spec.clone)) ??
    (spec.accountKinds === undefined
      ? null
      : accountKindsProblem(spec.accountKinds, spec.credential !== undefined)) ??
    accountEnvProblem(spec.accountEnv, spec.accountKinds) ??
    (spec.llmHosts === undefined ? null : llmHostsProblem(spec.llmHosts)) ??
    modelAuthProblem(spec.modelAuth) ??
    seedPromptFlagProblem(spec.seedPromptFlag) ??
    staticPathsProblem(spec.staticPaths);
  if (shape !== null) return shape;
  // A spec that isn't JSON-round-trippable cannot reach a box: it travels to
  // `agentbox-ctl` over `agents.list` as JSON. Catching it here keeps that
  // guarantee true for plugin agents too.
  try {
    JSON.parse(JSON.stringify(raw));
  } catch {
    return 'not JSON-serializable';
  }
  return null;
}

function normalize(raw: unknown): AgentsFile {
  const parsed = raw as AgentsFile;
  if (!parsed || parsed.version !== AGENTS_FILE_VERSION || !Array.isArray(parsed.agents)) {
    // Unrecognized shape → treat as empty, never throw. A corrupt agents.json
    // must not brick every box command; the same rule `plugins.json` follows.
    return { ...EMPTY };
  }
  return parsed;
}

/**
 * Synchronous read. Missing or corrupt file → empty.
 *
 * Sync on purpose: this feeds the spec table, which the relay, the hub and
 * `sandbox-core` all read without awaiting. It is the same trade
 * `readPluginRegistrySync` makes for providers.
 */
export function readAgentRegistrySync(path: string = AGENTS_FILE): AgentsFile {
  try {
    if (!existsSync(path)) return { ...EMPTY };
    return normalize(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return { ...EMPTY };
  }
}

/**
 * The spec rows contributed by installed agent packages, in registration order.
 *
 * A record whose API version this build does not support is skipped rather than
 * fatal: an agent added by a newer AgentBox must not break an older one, it
 * just isn't available. Same for an individual spec that fails validation — the
 * file may have been hand-edited since `agent add` checked it.
 */
export function pluginAgentSpecs(path: string = AGENTS_FILE): AgentSyncSpec[] {
  const out: AgentSyncSpec[] = [];
  for (const record of readAgentRegistrySync(path).agents) {
    if (!isSupportedAgentApiVersion(record.apiVersion)) continue;
    for (const spec of Object.values(record.specs ?? {})) {
      if (agentSpecProblem(spec) === null) out.push(spec);
    }
  }
  return out;
}

/** The package that contributed `agentId`, or undefined for a built-in. */
export function pluginForAgent(
  agentId: string,
  path: string = AGENTS_FILE,
): AgentPluginRecord | undefined {
  return readAgentRegistrySync(path).agents.find((r) => agentId in (r.specs ?? {}));
}

/**
 * Read for a read-modify-WRITE. Unlike `readAgentRegistrySync` — which degrades
 * a corrupt file to empty so no command bricks — this REFUSES to proceed on an
 * unparseable file, because the alternative is overwriting a recoverable
 * `agents.json` and silently dropping every other registered agent. A genuinely
 * missing file is still an empty start.
 */
async function readForWrite(path: string): Promise<AgentsFile> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ...EMPTY };
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON — fix or remove it before adding an agent`);
  }
  const file = parsed as AgentsFile;
  if (!file || file.version !== AGENTS_FILE_VERSION || !Array.isArray(file.agents)) {
    throw new Error(`${path} is not a recognized agent registry — fix or remove it`);
  }
  return file;
}

async function writeRegistry(path: string, file: AgentsFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
}

/** Register (or re-register) one package's agents. Replaces any prior record for it. */
export async function addAgentPluginRecord(
  record: AgentPluginRecord,
  path: string = AGENTS_FILE,
): Promise<void> {
  const file = await readForWrite(path);
  file.agents = [...file.agents.filter((r) => r.packageName !== record.packageName), record];
  await writeRegistry(path, file);
}

/** Remove a package's registration. Returns false when it wasn't registered. */
export async function removeAgentPluginRecord(
  packageName: string,
  path: string = AGENTS_FILE,
): Promise<boolean> {
  const file = await readForWrite(path);
  const before = file.agents.length;
  file.agents = file.agents.filter((r) => r.packageName !== packageName);
  if (file.agents.length === before) return false;
  await writeRegistry(path, file);
  return true;
}
