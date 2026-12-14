// Projects: the registered project folders a box is created from, the
// checkouts registry (which machine has which repo where), and the project
// checkpoint store. Served at /api/v1/{projects,checkouts,checkpoints}/* and
// /api/rpc/projects/*.
//
// The request checks are the hand-written routes' own, in their order, with
// their messages: old clients show the message of a 400 as is, and these
// routes answered several of them from cross-field rules (exactly one of two
// body shapes, exactly one query scope) a plain object schema cannot order the
// same way. Each input is therefore `checked(parse, schema)`: `parse` answers
// the old message or the normalized value, and `schema` describes the wire.
import { z } from 'zod';
import { asReturned } from './as-returned.js';
import { hubContract } from './base.js';
import { apiErrors } from './errors.js';
import { PROJECT_NAME_MESSAGE, PROJECT_NAME_RE } from './forms.js';
import { normalizeProjectSubdirLocal } from './helpers.js';

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/** The documented `schema`, validated by the old route's own `parse` first. */
function checked<S extends z.ZodType>(parse: (raw: unknown) => Parsed<unknown>, schema: S) {
  return z.preprocess((raw, ctx) => {
    const res = parse(raw);
    if (res.ok) return res.value;
    ctx.addIssue({ code: 'custom', message: res.message, input: raw });
    return z.NEVER;
  }, schema);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The JSON body as the old `readJson` saw it: an absent body reads as `{}`. */
function bodyOf(raw: unknown): unknown {
  return raw === undefined ? {} : raw;
}

/** A query value as `URLSearchParams.get` read it: the first one, or absent. */
function queryValue(v: unknown): string | undefined {
  if (Array.isArray(v)) return queryValue(v[0]);
  return typeof v === 'string' ? v : undefined;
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

const idParams = z.object({ id: z.string() });
const okSchema = z.object({ ok: z.literal(true) });

// ── shared output shapes ──
//
// Served as the backend builds them (`asReturned`): its keys, in its order.

export const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  repo: z.string().optional(),
  defaultBranch: z.string().optional(),
  provider: z.string().optional(),
  createdAt: z.number().optional(),
  lastProvider: z
    .string()
    .nullable()
    .optional()
    .describe(
      "The provider this project's last box was created with — the pre-selection a create picker should open on. Advisory, not a contract: it may be a `docker:<alias>` remote-docker spec, and it may name a provider that is not configured (or no longer exists) on this host, so clamp it against GET /providers and fall back to docker. Absent until a create has been recorded.",
    ),
  lastAgent: z
    .string()
    .nullable()
    .optional()
    .describe(
      'The agent that box was created for, as a create-picker default. Same caveats as lastProvider — clamp against GET /agents. Never `none`: an agentless create records only the provider.',
    ),
  lastUsedAt: z
    .number()
    .nullable()
    .optional()
    .describe('Epoch ms of the create those two fields describe.'),
  currentBranch: z.string().nullable().optional(),
  needsSetup: z
    .boolean()
    .optional()
    .describe('No agentbox.yaml + no default snapshot — the create form offers the setup wizard'),
  originUrl: z
    .string()
    .nullable()
    .optional()
    .describe('Repo origin remote URL (hosted source only)'),
  projectSlug: z
    .string()
    .nullable()
    .optional()
    .describe('Custody projects/<slug> key (hosted source only)'),
  custodySlugs: z
    .array(z.string())
    .optional()
    .describe(
      "Every custody `projects/<slug>` key this project's files may sit under, best first: the repo key's slug (ssh aliases expanded where the folder is), the origin's, the registered one, the legacy `owner__repo`. Join custody entries to projects on these.",
    ),
  workspaceId: z
    .string()
    .optional()
    .describe('The workspace this project was discovered under, when one lists it.'),
  kind: z
    .enum(['multi-repo'])
    .optional()
    .describe(
      'Set on a multi-repo project (a hub record holding several repos, `mr-` id). Absent on a repo project, whose repo is its own.',
    ),
  repos: z
    .array(z.lazy(() => projectRepoSchema))
    .optional()
    .describe(
      "A multi-repo project's repos, the primary flagged. `repo` and `originUrl` are the primary's.",
    ),
  hosts: z
    .record(
      z.string(),
      z.lazy(() => projectHostSchema),
    )
    .optional()
    .describe(
      "A multi-repo project's container folder on each machine linked to it, keyed by machine id.",
    ),
});
export type Project = z.infer<typeof projectSchema>;

/** One repo of a multi-repo project. */
export const projectRepoSchema = z
  .object({
    url: z.string().describe('Credential-free git URL.'),
    path: z.string().describe('Its folder under `/workspace`: one segment.'),
    primary: z
      .literal(true)
      .optional()
      .describe('The primary repo: what `Box.branch` and `Project.repo` name.'),
  })
  .meta({ title: 'ProjectRepo' });
export type ProjectRepo = z.infer<typeof projectRepoSchema>;

export const projectHostSchema = z.object({
  folder: z.string().describe('Absolute container folder on that machine.'),
  label: z.string().optional().describe('Hostname, display only.'),
  seenAt: z.string().describe('When that machine last linked it.'),
});

/** A repo as a client sends it: `path` defaults to the repo name, `primary` to the first. */
const projectRepoInputSchema = z.object({
  url: z.string({ error: 'every repo needs a url' }).describe('Git URL, without credentials.'),
  path: z.string().optional().describe('Folder under `/workspace` (default: the repo name).'),
  primary: z.boolean().optional().describe('At most one; default: the first repo.'),
});

const projectReposInput = z
  .array(projectRepoInputSchema, { error: 'repos must be a list of { url, path?, primary? }' })
  .min(1, 'a project needs at least one repo')
  .max(32, 'at most 32 repos per project');

/** A multi-repo project record, as its own routes return it. */
export const multiRepoProjectSchema = z
  .object({
    id: z.string().describe('`mr-` and 16 hex, generated.'),
    name: z.string(),
    repos: z.array(projectRepoSchema),
    hosts: z.record(z.string(), projectHostSchema),
    configUpdatedAt: z.string().optional().describe('When its agentbox.yaml was last saved.'),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ title: 'MultiRepoProject' });
export type MultiRepoProject = z.infer<typeof multiRepoProjectSchema>;

/** A repo project registered by URL (`POST /projects/repo`). */
export const repoProjectSchema = z
  .object({
    id: z
      .string()
      .describe('The repo key: the id every box of this repo groups under, on every hub.'),
    name: z.string().describe('The repo name.'),
    originUrl: z.string().describe('Credential-free git URL the hub clones.'),
    slug: z.string().optional().describe('Custody slug its seed sits under, when set.'),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ title: 'RepoProject' });
export type RepoProject = z.infer<typeof repoProjectSchema>;

/** Byte cap of a project's stored agentbox.yaml. */
export const PROJECT_CONFIG_MAX_BYTES = 64 * 1024;

export const projectConfigSchema = z
  .object({
    config: z.string().nullable().describe('The raw YAML; `null` when none is stored.'),
    updatedAt: z.string().optional().describe('When it was last saved.'),
  })
  .describe("A multi-repo project's own agentbox.yaml, as stored on the hub.");
export type ProjectConfig = z.infer<typeof projectConfigSchema>;

export const branchListSchema = z.object({
  current: z
    .string()
    .nullable()
    .optional()
    .describe("The repo's current HEAD (the default base ref)"),
  branches: z.array(z.string()).describe('Local + remote-tracking branch names'),
});

export const promptRequestSchema = z
  .object({
    id: z
      .string()
      .describe(
        'Content-addressed over the question itself (`<topic>:<digest>`). Echo it back in the answer; if the question has since changed the id no longer matches and the create refuses rather than applying an answer to a different question.',
      ),
    topic: z.string().describe('Machine-stable reason this prompt exists: `carry`, `model-auth`.'),
    kind: z.enum(['confirm', 'select', 'text']),
    heading: z.string().optional().describe('A short label for the question (a tab or step name).'),
    title: z.string(),
    body: z.string().optional(),
    choices: z
      .array(
        z.object({
          value: z.string(),
          label: z.string(),
          hint: z.string().optional(),
          danger: z.boolean().optional(),
          exclusive: z
            .boolean()
            .optional()
            .describe('In a `multiple` select, means "none of the others". Ignored otherwise.'),
        }),
      )
      .optional()
      .describe('Required for `select`.'),
    multiple: z
      .boolean()
      .optional()
      .describe(
        '`select` only: several choices may be picked, and the answer is their values joined by `,`. A client that does not know the flag renders a plain single select and posts ONE value, which is the n=1 encoding of the same answer.',
      ),
    defaultValue: z.string().optional(),
    detail: z
      .object({ type: z.string(), summary: z.string() })
      .optional()
      .describe(
        'Typed extra content, discriminated by `type` (`file-table` | `credential` | `credential-list` | `text`). Every variant carries `summary`, so an unknown one still renders.',
      ),
    required: z
      .boolean()
      .optional()
      .describe(
        'No safe fallback: a create that leaves this unanswered is refused rather than defaulted.',
      ),
    fallback: z
      .object({ value: z.string(), reason: z.string() })
      .describe('What happens if nobody answers.'),
    nonInteractiveHint: z
      .string()
      .optional()
      .describe('The flags or env vars that decide this question up front.'),
  })
  .describe(
    'One question to put to the user. The generic half (`kind`, `title`, `body`, `choices`) is enough to render and answer ANY prompt, including one this client has never seen. `detail` is the opt-in half: a client that recognises the variant draws it properly (a file table, a credential card) and one that does not renders its `summary`.',
  );

export const createPreflightSchema = z.object({
  prompts: z.array(promptRequestSchema),
  unavailable: z
    .array(z.object({ topic: z.string(), reason: z.string() }))
    .describe('Gates this hub cannot run, and why.'),
});

export type CreatePreflight = z.infer<typeof createPreflightSchema>;

export const projectSeedSchema = z.object({
  custodyAvailable: z
    .boolean()
    .describe('False when this hub is not a control box (no custody store)'),
  seed: z
    .object({
      slug: z.string(),
      originUrl: z.string().optional(),
      baseBranch: z.string().optional(),
      repoHeadSha: z.string().optional().describe('Full commit the working tree sat on'),
      capturedAt: z.string().optional().describe('ISO timestamp of the last seed push'),
      hasEnv: z.boolean().describe('env/secret tarball present'),
      hasUntracked: z.boolean().describe('untracked-files tarball present'),
      totalBytes: z.number(),
      entries: z.array(
        z.object({
          name: z.string(),
          size: z.number(),
          sha256: z.string(),
          updatedAt: z.string(),
        }),
      ),
    })
    .nullable()
    .describe('Null when nothing has been pushed for this project.'),
});

/**
 * A string read back from a registry file, documented with its format but not
 * checked against it: a row the store accepted must not turn a listing into a
 * 500.
 */
function storedFormat(format: 'uuid' | 'date-time') {
  return z.stringFormat(format, () => true);
}

export const checkoutSchema = z
  .object({
    repoKey: z
      .string()
      .describe(
        'Machine-independent repo identity: `host/path`, lowercased, without scheme, user, port or `.git` (`github.com/acme/web`); `local:<machineId>:<path>` for a local-path remote.',
      ),
    machineId: storedFormat('uuid'),
    folder: z.string().describe('Absolute folder on that machine.'),
    label: z.string().describe('The machine’s hostname, display only.'),
    seenAt: storedFormat('date-time').describe('Last report.'),
    head: z.string().optional().describe('Checked-out branch at the last report.'),
  })
  .describe('One machine’s checkout of one repo.');
export type Checkout = z.infer<typeof checkoutSchema>;

export const checkpointItemSchema = z.object({
  name: z.string(),
  provider: z.string().describe("'docker' or the cloud backend name."),
  kind: z.string(),
  sourceBoxName: z.string().optional(),
  createdAt: z.string().optional(),
  isDefault: z.boolean().describe("Resolved server-side against the project's effective config."),
});

export const checkpointListingSchema = z.object({
  projects: z.array(
    z.object({
      segment: z.string().describe('The store segment (`<hash>-<name>`).'),
      projectRoot: z
        .string()
        .optional()
        .describe('Absent for an orphan segment whose project config was GC-ed.'),
      label: z.string(),
      repo: z
        .string()
        .optional()
        .describe(
          "Set for the checkpoints of boxes this hub's worker built from a repo (`host/path`).",
        ),
      subdir: z.string().optional().describe("With repo: the project's folder in it."),
      unmatched: z
        .boolean()
        .optional()
        .describe('Neither a project config nor a repo: removable only by `segment`.'),
      items: z.array(checkpointItemSchema),
    }),
  ),
});

export const checkpointRemoveResultSchema = z.object({
  ok: z.literal(true),
  removed: z.array(z.string()).describe('Providers the checkpoint was deleted from.'),
  clearedKeys: z
    .array(z.string())
    .describe('Default-checkpoint config pointers cleared in the project layer.'),
  warnedKeys: z
    .array(z.string())
    .describe("Dangling pointers in a layer we can't auto-edit (warned, not cleared)."),
  clearedHubDefaults: z
    .array(z.string())
    .optional()
    .describe('Providers whose hub repo default named the removed checkpoint (cleared).'),
});

export const checkpointDefaultResultSchema = z.object({
  ok: z.literal(true),
  provider: z.string(),
  ref: z.string().nullable(),
  repo: z.string().describe('The repo (`host/path`).'),
  subdir: z.string().optional(),
  previous: z.string().optional().describe('The default this replaced or cleared.'),
});

// ── POST /projects ──

export { PROJECT_NAME_RE };

/** `{ path }` registers a folder that exists; `{ parent, name, git? }` creates `<parent>/<name>` first. */
function parseProject(
  raw: unknown,
): Parsed<{ path: string } | { parent: string; name: string; git: boolean }> {
  const body = bodyOf(raw);
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const { path, parent, name, git } = body;
  const hasPath = typeof path === 'string' && path.length > 0;
  const hasCreate = parent !== undefined || name !== undefined || git !== undefined;
  // Exactly one shape: `path` would otherwise win and silently skip the create.
  if (hasPath && hasCreate) {
    return { ok: false, message: 'send either { path } or { parent, name }, not both' };
  }
  if (hasPath) return { ok: true, value: { path } };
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
      message: PROJECT_NAME_MESSAGE,
    };
  }
  const g = optionalBool(git, 'git');
  if (!g.ok) return g;
  return { ok: true, value: { parent, name, git: g.value ?? false } };
}

const projectInput = checked(
  parseProject,
  z.union([
    z.object({ path: z.string().describe('Absolute path to the folder.') }).meta({
      title: 'RegisterProject',
    }),
    z
      .object({
        parent: z.string().describe('Absolute path of the existing folder to create into.'),
        name: z
          .string()
          .regex(PROJECT_NAME_RE)
          .describe('New folder name (one path segment, no leading dot).'),
        git: z
          .boolean()
          .default(false)
          .describe('Initialize a git repository with an initial commit.'),
      })
      .meta({ title: 'CreateProject' }),
  ]),
);

// ── POST /projects/{id}/restore ──

function parseRestore(raw: unknown): Parsed<{
  bot: string;
  stamp?: string;
  name?: string;
  provider?: string;
  into?: string;
  force?: boolean;
  persistent?: boolean;
}> {
  const body = bodyOf(raw);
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
  // Absolute-only: a working directory is client state that does not travel
  // over an API, and the hub daemon's cwd is wherever it happened to be started.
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

const restoreBody = checked(
  parseRestore,
  z.object({
    bot: z.string().describe('Which bot to bring back.'),
    stamp: z
      .string()
      .optional()
      .describe("Which backup. Default: whatever the bot's `latest` points at."),
    name: z.string().optional().describe('Name for the new box (default: the bot name).'),
    provider: z
      .string()
      .optional()
      .describe(
        'Provider for the new box (default: the one the bundle was captured on). A bundle is provider-neutral files, so this may differ.',
      ),
    into: z
      .string()
      .optional()
      .describe(
        "Where the restored workspace lives, on the HUB's machine. MUST be absolute — a working directory is client state that does not travel over an API.",
      ),
    force: z
      .boolean()
      .optional()
      .describe(
        'Proceed even when the source box is still running, or the destination is not empty.',
      ),
    persistent: z
      .boolean()
      .optional()
      .describe(
        'Always-on flag for the restored box. Defaults to true — a bot is an always-on box, and a restored one is the same bot.',
      ),
  }),
);

// ── POST /projects/{id}/create-preflight ──

function parseCreatePreflight(
  raw: unknown,
): Parsed<{ agent: string; provider?: string; carryAsk?: boolean }> {
  const body = bodyOf(raw);
  if (!isObject(body)) return { ok: false, message: 'body must be a JSON object' };
  const agent = typeof body.agent === 'string' ? body.agent.trim() : '';
  if (agent.length === 0) return { ok: false, message: 'agent is required (string)' };
  const provider = optionalString(body.provider, 'provider');
  if (!provider.ok) return provider;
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

const createPreflightBody = checked(
  parseCreatePreflight,
  z.object({
    agent: z
      .string()
      .describe(
        'Agent the box would run; decides which agent-specific gates apply. `none` for an agentless box.',
      ),
    provider: z.string().optional(),
    carryAsk: z
      .boolean()
      .optional()
      .describe(
        "Re-open a carry approval this project already gave, so the table is shown again (the API's `--carry ask`).",
      ),
  }),
);

// ── GET|PUT /checkouts ──

const MACHINE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

type CheckoutRow = { repoKey: string; folder: string; head?: string };

function parseCheckoutRows(v: unknown, field: string): Parsed<CheckoutRow[]> {
  if (v === undefined) return { ok: true, value: [] };
  if (!Array.isArray(v)) return { ok: false, message: `${field} must be an array` };
  if (v.length > 500) return { ok: false, message: `too many ${field} (max 500)` };
  const out: CheckoutRow[] = [];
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
 * One machine's report. A report with no machine id is refused: a hostname
 * alone vouches for nothing, and there is no legacy hostname-keyed data to adopt.
 */
function parseCheckoutReport(raw: unknown): Parsed<{
  machineId: string;
  label: string;
  entries: CheckoutRow[];
  removed: { repoKey: string; folder: string }[];
}> {
  const body = bodyOf(raw);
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

function parseCheckoutFilter(raw: unknown): Parsed<{ repoKey?: string; machineId?: string }> {
  const query = isObject(raw) ? raw : {};
  const repoKey = queryValue(query.repoKey);
  const machineId = queryValue(query.machineId);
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

// ── GET|DELETE /checkpoints, PUT /checkpoints/default ──

const CHECKPOINT_PROVIDER_RE = /^[a-z][a-z0-9-]{0,39}$/;
const CHECKPOINT_SEGMENT_RE = /^[0-9a-f]{16}-[a-z0-9_]{1,32}$/;

/** A checkpoint name as a path segment of the store: no separators, no `.`/`..`. */
function isCheckpointName(v: string): boolean {
  return v.length > 0 && v.length <= 200 && !/[/\\\0]/.test(v) && v !== '.' && v !== '..';
}

/** A project's folder inside its repo: optional, relative, no traversal. `''` reads as absent. */
function parseProjectSubdir(v: unknown, field: string): Parsed<string | undefined> {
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

interface CheckpointScope {
  project?: string;
  repo?: string;
  subdir?: string;
  segment?: string;
}

/**
 * Which store a checkpoint query names: `project` (an absolute project root on
 * the hub's machine), `repo` (+ `subdir`), or `segment` (an unmatched `-g`
 * group; DELETE only). Exactly one.
 */
function parseCheckpointScope(
  query: Record<string, unknown>,
  opts: { allowSegment: boolean },
): Parsed<CheckpointScope> {
  const project = queryValue(query.project);
  const repo = queryValue(query.repo);
  const segment = queryValue(query.segment);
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
  const sub = parseProjectSubdir(queryValue(query.subdir), 'subdir');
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

/** A multi-repo project id (`mr-<16 hex>`), as the hub mints them. */
const MULTI_REPO_PROJECT_ID_RE = /^mr-[0-9a-f]{16}$/;

function parseCheckpointList(
  raw: unknown,
): Parsed<CheckpointScope & { global?: '1'; projectId?: string }> {
  const query = isObject(raw) ? raw : {};
  if (queryValue(query.global) === '1') return { ok: true, value: { global: '1' } };
  const projectId = queryValue(query.projectId);
  if (projectId) {
    if (queryValue(query.project) || queryValue(query.repo)) {
      return { ok: false, message: 'send exactly one of project, repo or projectId' };
    }
    if (!MULTI_REPO_PROJECT_ID_RE.test(projectId)) {
      return { ok: false, message: 'projectId must be a multi-repo project id (mr-…)' };
    }
    return { ok: true, value: { projectId } };
  }
  if (!queryValue(query.project) && !queryValue(query.repo)) {
    return {
      ok: false,
      message:
        'project is required (an absolute project root), or repo (a repo URL), or projectId (a multi-repo project), or pass global=1',
    };
  }
  return parseCheckpointScope(query, { allowSegment: false });
}

function parseCheckpointRemove(
  raw: unknown,
): Parsed<CheckpointScope & { ref: string; provider?: string }> {
  const query = isObject(raw) ? raw : {};
  const scope = parseCheckpointScope(query, { allowSegment: true });
  if (!scope.ok) return scope;
  const ref = queryValue(query.ref);
  if (!ref) return { ok: false, message: 'ref is required (the checkpoint name)' };
  if (!isCheckpointName(ref)) return { ok: false, message: 'ref is not a checkpoint name' };
  const provider = queryValue(query.provider);
  if (provider !== undefined && provider !== '' && !CHECKPOINT_PROVIDER_RE.test(provider)) {
    return { ok: false, message: 'provider is not a provider name' };
  }
  return {
    ok: true,
    value: { ...scope.value, ref, ...(provider ? { provider } : {}) },
  };
}

function parseCheckpointDefault(raw: unknown): Parsed<{
  repo: string;
  subdir?: string;
  provider: string;
  ref: string | null;
}> {
  const body = bodyOf(raw);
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
    value: { repo, ...(sub.value ? { subdir: sub.value } : {}), provider, ref },
  };
}

const repoParam = z
  .string()
  .max(1024)
  .optional()
  .describe(
    "A repo URL (https, scp or ssh form): the checkpoints of the boxes this hub's worker built from it.",
  );
const subdirParam = z
  .string()
  .max(512)
  .optional()
  .describe("With repo: the project's folder inside the repo (no `..`). Omit for the repo root.");

export const checkoutsContract = {
  list: hubContract
    .route({
      method: 'GET',
      path: '/checkouts',
      tags: ['Checkouts'],
      summary: 'List the checkouts registry',
      description:
        'Which machine has which repo checked out where, keyed by machine id and repo key, newest report first. Two machines with the same repo at different folders are two rows under one `repoKey`. Filled by `PUT /checkouts` (the CLI reports on create, workspace add/rescan and manager registration) and by projects registered on the hub itself. Rows not reported for 90 days are dropped. Empty on the hosted control plane.',
      successDescription: 'Checkouts',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'internal'))
    .input(
      checked(
        parseCheckoutFilter,
        z.object({
          repoKey: z
            .string()
            .optional()
            .describe('Only checkouts of this repo (e.g. `github.com/acme/web`).'),
          machineId: z.guid().optional().describe("Only one machine's checkouts."),
        }),
      ),
    )
    .output(asReturned(z.object({ checkouts: z.array(checkoutSchema) }))),

  report: hubContract
    .route({
      method: 'PUT',
      path: '/checkouts',
      tags: ['Checkouts'],
      summary: "Report a machine's checkouts",
      description:
        "A machine reports the folders it has, keyed by the repo key it computed itself (ssh aliases expanded on that machine; the hub accepts the key as sent and never re-derives one). Idempotent: the last report per (repoKey, machineId, folder) wins. `removed` drops checkouts the machine no longer finds on disk; a report only ever touches the reporter's own rows. A report without a `machineId` is refused (400). A member reports from their computer's device token only.",
      successDescription: 'The rows this report wrote',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'internal', 'backend_unavailable'),
    )
    .input(
      checked(
        parseCheckoutReport,
        z.object({
          machineId: z.guid().describe("The reporter's `~/.agentbox/machine-id`."),
          label: z.string().describe("The reporter's hostname (display only)."),
          entries: z.array(
            z.object({
              repoKey: z.string(),
              folder: z.string().describe('Absolute, realpath’d folder.'),
              head: z.string().optional().describe('Checked-out branch, informational.'),
            }),
          ),
          removed: z.array(z.object({ repoKey: z.string(), folder: z.string() })).optional(),
        }),
      ),
    )
    .output(asReturned(z.object({ checkouts: z.array(checkoutSchema) }))),
};

export const checkpointsContract = {
  list: hubContract
    .route({
      method: 'GET',
      path: '/checkpoints',
      tags: ['Checkpoints'],
      summary: "List a project's (or every project's) checkpoints",
      description:
        "The project checkpoint store lives on the hub machine. Pass `?project=<abs root>` for one project (keyed by its absolute path), `?projectId=<mr-…>` for a multi-repo project's (one group per repo set its boxes were built from), `?repo=<url>[&subdir=<folder>]` for the cloud checkpoints of the boxes this hub's worker built from that repo (keyed by the repo, since the worker builds from throwaway clones; every spelling of one repo is one key), or `?global=1` for every project. Backs `agentbox checkpoint ls` / `ls -g`.",
      successDescription: 'Checkpoints',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      checked(
        parseCheckpointList,
        z.object({
          project: z
            .string()
            .optional()
            .describe('Absolute project root (one of project, repo or global=1).'),
          repo: repoParam,
          subdir: subdirParam,
          projectId: z
            .string()
            .optional()
            .describe(
              "A multi-repo project id (`mr-…`): its boxes' cloud checkpoints, one group per repo set.",
            ),
          global: z.literal('1').optional().describe('List checkpoints for every project.'),
        }),
      ),
    )
    .output(asReturned(checkpointListingSchema)),

  remove: hubContract
    .route({
      method: 'DELETE',
      path: '/checkpoints',
      // A DELETE's compact input is its body; this one is all query.
      inputStructure: 'detailed',
      tags: ['Checkpoints'],
      summary: 'Delete a checkpoint',
      description:
        "Removes one checkpoint from every store that had it and sweeps any dangling default-checkpoint pointer (project config for a project; the hub's repo default for a repo). Exactly one of project, repo or segment. Backs `agentbox checkpoint rm`.",
      successDescription: 'Deleted',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      z.object({
        query: checked(
          parseCheckpointRemove,
          z.object({
            project: z.string().optional().describe('Absolute project root.'),
            repo: z
              .string()
              .max(1024)
              .optional()
              .describe("A repo URL: a checkpoint of a box this hub's worker built from it."),
            subdir: z
              .string()
              .max(512)
              .optional()
              .describe("With repo: the project's folder inside the repo."),
            segment: z
              .string()
              .regex(CHECKPOINT_SEGMENT_RE)
              .optional()
              .describe(
                'A store segment from an `unmatched` group of the global listing (no project, no repo).',
              ),
            ref: z.string().describe('The checkpoint name.'),
            provider: z.string().optional().describe('Scope the delete to one provider store.'),
          }),
        ),
      }),
    )
    .output(asReturned(checkpointRemoveResultSchema)),

  setDefault: hubContract
    .route({
      method: 'PUT',
      path: '/checkpoints/default',
      tags: ['Checkpoints'],
      summary: "Set or clear the hub's default checkpoint for a repo",
      description:
        "What a worker create from that repo (+ folder) on that provider starts from when the requester sends no snapshot. A requested snapshot (the `--snapshot` flag, then the requester's project config) still wins. Cleared automatically when the checkpoint is deleted. Backs `agentbox checkpoint set-default` and `checkpoint create --set-default` on a worker-built box.",
      successDescription: 'The default as now set',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      checked(
        parseCheckpointDefault,
        z.object({
          repo: z.string().max(1024).describe('A repo URL.'),
          subdir: z.string().max(512).optional().describe("The project's folder inside the repo."),
          provider: z.string().describe('A cloud provider (not docker).'),
          ref: z.string().nullable().describe('The checkpoint name, or null to clear the default.'),
        }),
      ),
    )
    .output(asReturned(checkpointDefaultResultSchema)),
};

export const projectsContract = {
  list: hubContract
    .route({
      method: 'GET',
      path: '/projects',
      tags: ['Projects'],
      summary: 'List registered projects',
      successDescription: 'Projects',
    })
    .errors(apiErrors('unauthorized'))
    .output(asReturned(z.object({ projects: z.array(projectSchema) }))),

  add: hubContract
    .route({
      method: 'POST',
      path: '/projects',
      tags: ['Projects'],
      summary: 'Register a folder as a project, or create a new one',
      description:
        'Exactly one body shape. `{ path }` registers a folder that already exists. ' +
        '`{ parent, name, git? }` creates `<parent>/<name>` (empty, or with `git: true` a repo on `main` ' +
        'with a `.gitignore` and an initial commit) and registers it; refused when the target exists ' +
        'or the parent sits inside another project.',
      successDescription: 'Registered (or created and registered)',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(projectInput)
    .output(
      asReturned(
        z.object({
          ok: z.literal(true),
          id: z.string().describe('Project id (hash of the canonical root).'),
          path: z.string().describe('Canonical project root.'),
        }),
      ),
    ),

  remove: hubContract
    .route({
      method: 'DELETE',
      path: '/projects/{id}',
      tags: ['Projects'],
      summary: 'Unregister an empty project',
      description:
        'Folder/files on disk are untouched. A multi-repo project (`mr-` id) is deleted with its stored agentbox.yaml; refused (409) while it has boxes.',
      successDescription: 'Removed',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'backend_unavailable'))
    .input(idParams)
    .output(okSchema),

  bots: hubContract
    .route({
      method: 'GET',
      path: '/projects/{id}/bots',
      tags: ['Projects'],
      summary: 'Bots this project holds a backup of',
      description:
        'Every bot under `<project>/.agentbox/bots/`, alphabetically, each with its backups newest first and its manifest folded in. The source for a restore picker. `latest` is the stamp the bot\'s `latest` link resolves to, omitted when the link is missing or dangling. `state: false` on a backup means it captured only a workspace — restoring one gives a working box with a FRESH identity, which is not what "restore this bot" promises, so a picker must surface it. Read-only, but host-backed: the bundles are on the hub\'s own disk.',
      successDescription: 'Bots and their backups',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'backend_unavailable'))
    .input(idParams)
    .output(
      asReturned(
        z.object({
          bots: z
            .array(
              z.object({
                bot: z.string().optional(),
                latest: z.string().optional(),
                backups: z
                  .array(
                    z.object({
                      stamp: z.string().optional(),
                      agent: z.string().optional(),
                      state: z.boolean().optional(),
                      boxName: z.string().optional(),
                      provider: z.string().optional(),
                    }),
                  )
                  .optional(),
              }),
            )
            .optional(),
        }),
      ),
    ),

  restore: hubContract
    .route({
      method: 'POST',
      path: '/projects/{id}/restore',
      // Compact input drops a body that is not an object when the path has a
      // param, and this route answers such a body with its own message.
      inputStructure: 'detailed',
      tags: ['Projects'],
      summary: 'Bring a backed-up bot back as a new box, identity included',
      description:
        "The inverse of `POST /boxes/{id}/backup`, and the opposite of `clone`: a clone deliberately starts a SECOND bot with a fresh identity, a restore puts the ORIGINAL one back — same gateway token, same channel pairings, same history, on whichever provider you point it at. Project-scoped because a bundle outlives the box it came from, which is what a backup is for; the project is what still exists. Two steps behind one call, exactly like `clone`: the bundle's workspace half is staged into `<project>/.agentbox/bots/{bot}/workspace` (or `into`) and registered as a project, then a normal create is enqueued in the ungated foreground lane; the STATE half is applied by the queue worker once the box's service has come up on its own. REFUSALS, both before anything is written: the source box still running (two live gateways cannot share one identity — the failure a per-box state dir exists to prevent), and a destination another box already runs on. `force` overrides both. A bundle with `state: false` is refused by name rather than half-delivered. Returns the create job — stream it through `GET /jobs/{jobId}/logs`. Backs `agentbox <service-agent> --restore <bot>`.",
      successDescription: 'Workspace staged; create job enqueued',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(z.object({ params: idParams, body: restoreBody }))
    .output(
      asReturned(
        z.object({
          jobId: z.string().optional(),
          name: z.string().optional(),
          workspace: z.string().optional(),
          provider: z.string().optional(),
          bot: z.string().optional(),
          stamp: z.string().optional(),
          agent: z.string().optional(),
          files: z.number().optional(),
          persistent: z.boolean().optional(),
        }),
      ),
    ),

  branches: hubContract
    .route({
      method: 'GET',
      path: '/projects/{id}/branches',
      tags: ['Projects'],
      summary: "List a project's branches",
      description:
        'Local + remote branches and the current HEAD, for the create-box base-branch picker.',
      successDescription: 'Branches',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(idParams)
    .output(asReturned(branchListSchema)),

  browse: hubContract
    .route({
      method: 'GET',
      path: '/folders',
      tags: ['Projects'],
      summary: "List a folder on the hub's machine",
      description:
        "The immediate subfolders of `path` (default: the hub user's home), for the folder picker that registers a project. Hidden folders are left out. Names only, never file contents. Admins and owners: a signed-in session, the hub token or the API key; a device token is refused (403). Outside the hub user's home (after resolving symlinks) only the owner may list, and a path through a hidden folder is refused for everyone (403).",
      successDescription: 'The folder and its subfolders',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'backend_unavailable'))
    .input(z.object({ path: z.string().optional().describe('Absolute path.') }))
    .output(
      z.object({
        path: z.string().describe('The folder listed, absolute.'),
        parent: z.string().nullable().describe('Null when there is none the caller may list.'),
        entries: z.array(
          z.object({
            name: z.string(),
            path: z.string(),
            isProject: z.boolean().describe('It holds a `.git` or an `agentbox.yaml`.'),
          }),
        ),
      }),
    ),

  createPreflight: hubContract
    .route({
      method: 'POST',
      path: '/projects/{id}/create-preflight',
      inputStructure: 'detailed',
      tags: ['Projects'],
      summary: 'What would creating a box here ask the user?',
      description:
        'The host-boundary questions a create for this project would ask — a project\'s `carry:` block, the host login a service agent would borrow — as `PromptRequest` objects a client renders and answers. Answers ride back on `POST /api/v1/boxes` as `opts.promptAnswers`.\n\nThe list comes from running the real gates with a collecting asker, so it can never differ from what the create asks. `unavailable` names each gate this hub cannot run and why: a control box has no local checkout of the project, so it can read neither the files a `carry:` block names nor the host logins a box would borrow, and says so rather than returning an empty list that looks like "nothing to ask".\n\nA client that skips this endpoint still creates boxes: every prompt carries a `fallback`. But a prompt marked `required` — `carry:`, whose silent answer would move host secrets — has no safe fallback, and a create that leaves it unanswered is refused.',
      successDescription: 'The questions this create would ask',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(z.object({ params: idParams, body: createPreflightBody }))
    .output(asReturned(createPreflightSchema)),

  get: hubContract
    .route({
      method: 'GET',
      path: '/projects/{id}',
      tags: ['Projects'],
      summary: 'Get one project',
      description:
        'The project as `GET /projects` lists it: a repo project, or a multi-repo project (`kind: "multi-repo"`, with its `repos`).',
      successDescription: 'The project',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .input(idParams)
    .output(asReturned(projectSchema)),

  createMultiRepo: hubContract
    .route({
      method: 'POST',
      path: '/projects/multi-repo',
      tags: ['Projects'],
      summary: 'Create a multi-repo project, or find the one a folder is linked to',
      description:
        "A multi-repo project holds several repos and owns none of them: on a PC it is a folder of clones, on the hub this record, with a generated id. Each repo's `path` is its folder under `/workspace` (default: the repo name); the primary is the one flagged, else the first. URLs must carry no credentials. With `host`, the call is idempotent: the project already linked to that machine's folder is returned (`created: false`); else a project with the same repos and no folder on that machine yet gains this one (another PC's copy, or one made in the web UI); else a new one is created and linked to it. A device token may only link its own machine. One repo may belong to several projects.",
      successDescription: 'The project, and whether it was created',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'backend_unavailable'))
    .input(
      z.object({
        name: z
          .string({ error: 'name is required' })
          .min(1, 'name is required')
          .describe('Display name.'),
        repos: projectReposInput,
        host: z
          .object({
            machineId: z
              .string({ error: 'host.machineId is required' })
              .regex(/^[0-9a-f-]{8,64}$/i, 'host.machineId is not a machine id'),
            folder: z
              .string({ error: 'host.folder is required' })
              .startsWith('/', 'host.folder must be an absolute path'),
            label: z.string().optional(),
          })
          .optional()
          .describe(
            "Link the project to a container folder on a PC (`getMachineId()` and the folder's absolute path).",
          ),
      }),
    )
    .output(z.object({ project: multiRepoProjectSchema, created: z.boolean() })),

  registerRepo: hubContract
    .route({
      method: 'POST',
      path: '/projects/repo',
      tags: ['Projects'],
      summary: 'Register a repo as a project',
      description:
        "A project the hub knows only by its repo: no folder on the hub's disk and no box yet. `GET /projects` lists it, and its `id` works wherever a project id does (a create clones the repo, like a create with `repoUrl`). The id is the repo key, which a box the hub builds from it groups under; once a project of the same repo is listed another way (a box created from a PC's folder), that project replaces this one, so the repo is listed once. `slug` is the custody slug the seed sits under when it is not the repo key's. Idempotent per organization: the same repo in any spelling returns the existing project (`created: false`). `agentbox hub project push` calls it after uploading the project's seed. Send the URL with any `~/.ssh/config` alias already expanded: the hub cannot read the PC's ssh config. URLs must carry no credentials.",
      successDescription: 'The project, and whether it was created',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z.object({
        repoUrl: z
          .string({ error: 'repoUrl is required' })
          .min(1, 'repoUrl is required')
          .describe('Git URL, without credentials.'),
        slug: z
          .string()
          .optional()
          .describe("Custody slug the project's seed was pushed under, when not the repo key's."),
      }),
    )
    .output(z.object({ project: repoProjectSchema, created: z.boolean() })),

  putRepos: hubContract
    .route({
      method: 'PUT',
      path: '/projects/{id}/repos',
      inputStructure: 'detailed',
      tags: ['Projects'],
      summary: "Replace a multi-repo project's repos",
      description:
        "Same rules as the create. A repo project's repo is its own, so this answers 400 for one. Boxes already created keep the repos they were made with.",
      successDescription: 'The project',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(z.object({ params: idParams, body: z.object({ repos: projectReposInput }) }))
    .output(multiRepoProjectSchema),

  getConfig: hubContract
    .route({
      method: 'GET',
      path: '/projects/{id}/config',
      tags: ['Projects'],
      summary: "Get a multi-repo project's agentbox.yaml",
      description:
        "The project's own `agentbox.yaml`, kept on the hub for boxes created from the web UI or the tray (a control box has no container folder to read one from). `config` is `null` when none is stored. A repo project has none here: its committed file is the one. Admin only: the file can carry environment values.",
      successDescription: 'The stored file',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(idParams)
    .output(projectConfigSchema),

  putConfig: hubContract
    .route({
      method: 'PUT',
      path: '/projects/{id}/config',
      inputStructure: 'detailed',
      tags: ['Projects'],
      summary: "Store a multi-repo project's agentbox.yaml",
      description: `Replaces the stored file; an empty string clears it. Refused (400) unless it is valid YAML with a mapping at the top, and at most ${String(PROJECT_CONFIG_MAX_BYTES / 1024)} KiB, and on a repo project. Unknown top-level keys are accepted and listed in \`warnings\`. A \`repos:\` list that differs from the project's replaces it, after the same checks as \`PUT /projects/{id}/repos\`. The text is stored as sent: nothing is executed or interpolated.`,
      successDescription: 'The stored file, with warnings',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(
      z.object({
        params: idParams,
        body: z.object({
          config: z
            .string({ error: 'config is required (a string; empty clears it)' })
            .describe('The raw YAML. An empty string clears the stored file.'),
        }),
      }),
    )
    .output(
      projectConfigSchema.extend({
        warnings: z.array(z.string()),
        repos: z
          .array(projectRepoSchema)
          .optional()
          .describe("The project's repos, when the file's `repos:` replaced them."),
      }),
    ),

  seed: hubContract
    .route({
      method: 'GET',
      path: '/projects/{id}/seed',
      tags: ['Projects'],
      summary: "Get a project's seed / custody status",
      description:
        'What `agentbox hub project push` stored on the control box (untracked + env/secret tarballs + manifest), as paths, hashes and timestamps only — never seed contents. `custodyAvailable` is false on a hub that is not a control box.',
      successDescription: 'Seed status',
    })
    .errors(apiErrors('unauthorized', 'not_found'))
    .input(idParams)
    .output(asReturned(projectSeedSchema)),

  checkouts: checkoutsContract,
  checkpoints: checkpointsContract,
};

/** The shapes the hand-written OpenAPI document names, so a `$ref` keeps its name. */
export const projectsCommonSchemas = {
  Project: { schema: projectSchema },
  ProjectRepo: { schema: projectRepoSchema },
  MultiRepoProject: { schema: multiRepoProjectSchema },
  BranchList: { schema: branchListSchema },
  PromptRequest: { schema: promptRequestSchema },
  CreatePreflight: { schema: createPreflightSchema },
  ProjectSeed: { schema: projectSeedSchema },
  Checkout: { schema: checkoutSchema },
  CheckpointItem: { schema: checkpointItemSchema },
  CheckpointListing: { schema: checkpointListingSchema },
  CheckpointRemoveResult: { schema: checkpointRemoveResultSchema },
  CheckpointDefaultResult: { schema: checkpointDefaultResultSchema },
};
