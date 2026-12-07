// Skills: the hub's skills library (custody `skills` scope), its update policy
// and pending versions, the "never sync" list, the skill bindings that pick a
// box's set, and the comparison with a machine's own skill dirs. Served at
// /api/v1/{skills,skill-machines,skill-skips,skill-bindings,skill-status} and
// /api/rpc/skills/*.
//
// Three routes stay plain route handlers because their bodies are bytes, not
// JSON: PUT /skills/{name} (a PC's upload), POST /skills/{name}/propose (a
// box's proposal) and GET /skills/{name}/tarball (the download).
import { z } from 'zod';
import { hubContract } from './base.js';
import { apiErrors } from './errors.js';
import { asReturned } from './as-returned.js';

/** An optional flag the routes read as `=== true`; any other value is ignored. */
const flag = () => z.boolean().optional().catch(undefined);

export type SkillOrigin =
  | { kind: 'upload' }
  | { kind: 'folder'; linked: true; path: string; host?: string; machineId?: string }
  | { kind: 'git'; url: string; ref?: string; path?: string; commit: string }
  | {
      kind: 'marketplace';
      marketplace: string;
      url: string;
      ref?: string;
      plugin: string;
      commit: string;
    };

export const skillPolicySchema = z.enum(['auto', 'manual']);
export type SkillPolicy = z.infer<typeof skillPolicySchema>;

// Key order is the backend's own (summarize() in the skills module): zod emits
// keys in schema order, and the wire kept that order before the contract.
export const skillSummarySchema = z.object({
  name: z.string(),
  description: z.string(),
  current: z.string().describe('Tree hash of the current version'),
  size: z.int().describe('Unpacked bytes'),
  files: z.int(),
  tarballBytes: z.int(),
  updatedAt: z.string(),
  source: z.object({
    host: z.string().optional(),
    machineId: z.string().optional(),
    path: z.string().optional(),
  }),
  versions: z.int().describe('Stored versions (max 5)'),
  origin: asReturned(
    (z.record(z.string(), z.unknown()) as unknown as z.ZodType<SkillOrigin>).describe(
      'Where the skill comes from: `{kind: upload | folder | git | marketplace, ...}`',
    ),
  ),
  policy: skillPolicySchema.describe(
    '`auto`: a new version becomes current; `manual`: it waits as `pending`',
  ),
  pending: z
    .object({
      version: z.string(),
      uploadedAt: z.string(),
      size: z.int(),
      files: z.int(),
      commit: z.string().optional(),
    })
    .optional()
    .describe('A newer version waiting for approval: the skill is behind'),
  broken: z
    .string()
    .optional()
    .describe(
      "Why the current version's stored tarball is unusable (stored cut short before imports were verified). Boxes can't install it; a re-upload of the skill replaces it.",
    ),
  owner: z
    .object({ id: z.string(), name: z.string() })
    .optional()
    .describe(
      'The person whose own skill this is: only the boxes they own get it. Absent for a team skill, which every box gets (and on a hub without user accounts, where every skill is a team skill).',
    ),
  teamRequest: z
    .object({ at: z.string() })
    .optional()
    .describe(
      'The owner asked an admin to move it into the team library (`POST /skills/{name}/team`).',
    ),
});
export type SkillSummary = z.infer<typeof skillSummarySchema>;

export const skillsListingSchema = z.object({
  seeded: z.boolean(),
  skills: z.array(skillSummarySchema),
  skipped: z
    .array(z.string())
    .describe(
      'Names marked "never sync" (`/skill-skips`), including ones the library does not hold. The automatic first seed leaves them out.',
    ),
});
export type SkillsListing = z.infer<typeof skillsListingSchema>;

export const skillMachineSchema = z.object({
  id: z.string().describe("The machine's id (`~/.agentbox/machine-id`)"),
  label: z.string(),
  self: z.boolean().describe("The hub's own machine"),
  online: z.boolean(),
});
export type SkillMachine = z.infer<typeof skillMachineSchema>;

export interface Finding {
  rule: string;
  path: string;
  line: number;
}

const compareStatusSchema = z.enum([
  'same',
  'differs',
  'local-only',
  'hub-only',
  'skipped',
  'unknown',
]);
export type CompareStatus = z.infer<typeof compareStatusSchema>;

export const skillCompareSchema = z.object({
  machine: skillMachineSchema,
  error: z.string().optional().describe('Why the machine side is missing'),
  rows: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      status: compareStatusSchema,
      newer: z.enum(['local', 'hub']).optional(),
      agents: z.array(z.string()),
      hub: z
        .object({
          current: z.string(),
          updatedAt: z.string(),
          pending: z.boolean(),
          broken: z.string().optional().describe('The stored copy is unusable; a Pull replaces it'),
        })
        .optional(),
      pc: z
        .object({
          treeSha: z.string(),
          dirs: z.array(z.string()).describe('Home-relative skill dirs holding it'),
          path: z.string(),
          size: z.int(),
          files: z.int(),
          problems: z.array(z.string()),
          findings: z.array(
            asReturned(z.record(z.string(), z.unknown()) as unknown as z.ZodType<Finding>),
          ),
          conflicting: z.boolean().optional(),
        })
        .optional(),
    }),
  ),
  outOfSync: z.int().describe('Rows not in sync; never a skipped one'),
  skipped: z.array(z.string()).optional().describe('Every skipped name (`/skill-skips`)'),
});
export type SkillCompare = z.infer<typeof skillCompareSchema>;
export type CompareRow = SkillCompare['rows'][number];

export const skillSkipsSchema = z.object({
  changed: z.boolean().optional().describe('On a write: whether it changed anything'),
  skipped: z.array(z.object({ name: z.string(), at: z.string() })),
});
export type SkillSkips = z.infer<typeof skillSkipsSchema>;

export interface SkillCandidate {
  name: string;
  description: string;
  path: string;
  size: number;
  files: number;
  problems: string[];
  findings: Finding[];
}

export interface SkillImportResult {
  name: string;
  version: string;
  changed: boolean;
  held: boolean;
  currentChanged: boolean;
  blobReplaced: boolean;
  skill: SkillSummary;
}

export interface AddSkillsResult {
  commit: string;
  candidates: SkillCandidate[];
  imported: SkillImportResult[];
  skipped: { name: string; reason: string }[];
}

export interface RefreshOutcome {
  name: string;
  status: 'up-to-date' | 'pending' | 'applied' | 'blocked' | 'failed' | 'not-refreshable';
  from?: string;
  to?: string;
  commit?: string;
  reason?: string;
}

export interface ApprovedSkill {
  name: string;
  from: string;
  to: string;
  skill: SkillSummary;
}

export interface SkillDiffFile {
  path: string;
  status: 'added' | 'removed' | 'modified';
  modeOnly?: boolean;
  binary?: boolean;
  before?: string;
  after?: string;
}

export interface SkillDiff {
  name: string;
  from: string;
  to: string;
  files: SkillDiffFile[];
  /** Absent on a hub from before Phase 6. */
  findings?: Finding[];
}

export interface SkillMdRead {
  name: string;
  version: string;
  content: string;
  files: { path: string; size: number; mode: number }[];
}

export interface SkillMdSaved extends SkillImportResult {
  findings: Finding[];
}

export interface SkillsStatus {
  pending: { name: string; version: string }[];
  boxes: { boxId: string; behind: string[] }[];
}

export type PullResult =
  | { name: string; status: 'imported' | 'unchanged' | 'held'; version: string }
  | { name: string; status: 'failed'; reason: string };

export type SendResult =
  | {
      name: string;
      status: 'installed' | 'replaced' | 'unchanged';
      dir: string;
      links?: string[];
      kept?: string[];
    }
  | { name: string; status: 'skipped' | 'failed'; reason: string };

export type BindingMode = 'include' | 'exclude';
export type BindingScope = 'global' | 'workspace' | 'project' | 'box';

export interface SkillBindingsDoc {
  schema: 1;
  global: Record<string, BindingMode>;
  workspace: Record<string, Record<string, BindingMode>>;
  project: Record<string, Record<string, BindingMode>>;
  box: Record<string, Record<string, BindingMode>>;
}

export interface ScopeBindings {
  scope: BindingScope;
  scopeId?: string;
  bindings: Record<string, BindingMode>;
}

export interface SkillSetPreview {
  library: boolean;
  projectKey?: string;
  skills: {
    name: string;
    included: boolean;
    from: 'box' | 'project' | 'workspace' | 'global' | 'default';
    description?: string;
    /** `kind=mcp` only: where the server runs. */
    placement?: 'box' | 'hub' | 'pc';
  }[];
}

const VERSION_RE = /^[0-9a-f]{7,64}$/;
const VERSION_MSG = 'version must be 7 to 64 hex characters';
const FROM_TO_MSG = 'from/to must be a version (7 to 64 hex characters)';
const POLICY_BODY = 'body must be {"policy": "auto"|"manual"}';
const POLICY_MSG = "policy must be 'auto' or 'manual'";
const MD_BODY = 'body must be {"content": "<SKILL.md>", "base"?: "<version>"}';
const MD_BASE = 'base must be the full version id the editor opened';

const skillName = z.string().describe('Skill name (the Agent Skills `name`)');
const teamMoveSchema = z.enum(['requested', 'published', 'unchanged', 'withdrawn']);
const machineId = z.string().describe('Machine id (`GET /skill-machines`)');

const bindingsScopeQuery = {
  kind: z
    .enum(['skill', 'mcp'])
    .optional()
    .describe('What the bindings select: library skills (default) or MCP servers'),
  scope: z
    .string()
    .optional()
    .describe('global | workspace | project | box (GET without it returns every scope)'),
  scopeId: z.string().optional(),
};

const OWNER_MACHINE =
  'Owner only: the signed-in session, the admin token (`X-Agentbox-Admin-Token`), or loopback on a token hub; a device token is refused.';

export const skillsContract = {
  list: hubContract
    .route({
      method: 'GET',
      path: '/skills',
      tags: ['Skills'],
      summary: 'List the skills library',
      description:
        'One row per stored skill (description, current version = tree hash, size, file count, source PC, updated, version count). `seeded` is true once any skill was ever imported and stays true after the last one is discarded, so the automatic first seed from a PC runs only once per hub. Backs `agentbox skills --list`.',
      successDescription: 'The library',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable'))
    .output(asReturned(skillsListingSchema)),

  add: hubContract
    .route({
      method: 'POST',
      path: '/skills',
      tags: ['Skills'],
      summary: 'Add skills from a git repo or a marketplace plugin',
      description:
        'The hub fetches the source itself. Body: `{git: {url, ref?, path?}}` or `{marketplace: {url, plugin, marketplace?, ref?}}`, plus `skills?` (names to import; default every one found), `policy?` (`auto` | `manual`; git and marketplace default to `manual`), `allowFindings?` and `dryRun?` (list what the source holds, import nothing). Answers `{commit, candidates, imported, skipped}`. A `file://` URL is accepted only from loopback on a local hub. Backs `agentbox skills add`.',
      successDescription: 'Added',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(
      asReturned(
        z.object({
          git: z
            .object({ url: z.string(), ref: z.string().optional(), path: z.string().optional() })
            .optional(),
          marketplace: z
            .object({
              url: z.string(),
              plugin: z.string(),
              marketplace: z.string().optional(),
              ref: z.string().optional(),
            })
            .optional(),
          skills: z.array(z.string()).optional(),
          policy: skillPolicySchema.optional(),
          allowFindings: z.boolean().optional(),
          dryRun: z.boolean().optional(),
        }),
      ),
    )
    .output(asReturned(z.record(z.string(), z.unknown()) as unknown as z.ZodType<AddSkillsResult>)),

  setPolicy: hubContract
    .route({
      method: 'PATCH',
      path: '/skills/{name}',
      tags: ['Skills'],
      summary: "Set a skill's update policy",
      description:
        'Body `{policy: auto | manual}`. `auto`: a new version becomes current at once and running boxes sync; `manual`: it waits as `pending` until approved. Answers the skill row.',
      successDescription: 'The skill row',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(
      z.object({
        name: skillName,
        policy: z
          .enum(['auto', 'manual'], {
            error: (iss) => (iss.input === undefined ? POLICY_BODY : POLICY_MSG),
          })
          .describe('The update policy'),
      }),
    )
    .output(asReturned(skillSummarySchema)),

  discard: hubContract
    .route({
      method: 'DELETE',
      path: '/skills/{name}',
      tags: ['Skills'],
      summary: 'Discard a skill',
      description:
        'Deletes the skill and every stored version. Its skill bindings stay, so a global `disable` still holds if a skill of the same name is imported again. Running boxes holding it drop it at their next sync, started now.',
      successDescription: 'Discarded',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(z.object({ name: skillName }))
    .output(z.object({ name: z.string(), removed: z.int() })),

  approve: hubContract
    .route({
      method: 'POST',
      path: '/skills/{name}/approve',
      tags: ['Skills'],
      summary: 'Apply a pending update',
      description:
        'The pending version becomes current, and every running box behind on it syncs. With `version` (what the caller reviewed), a pending version that has moved since is refused with `409 conflict`. Answers `{name, from, to, skill}`. Backs `agentbox skills approve`.',
      successDescription: 'Applied',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      z.object({
        name: skillName,
        version: z
          .string()
          .optional()
          .catch(undefined)
          .describe('The pending version the caller reviewed (7 to 64 hex)'),
      }),
    )
    .output(asReturned(z.record(z.string(), z.unknown()) as unknown as z.ZodType<ApprovedSkill>)),

  diff: hubContract
    .route({
      method: 'GET',
      path: '/skills/{name}/diff',
      tags: ['Skills'],
      summary: 'Diff two versions of a skill',
      description:
        'File-level changes between two stored versions, with text bodies (binary and large files are named only) and the secret-scan findings of the `to` side. Defaults: `to` = the pending version (else current), `from` = current (else the version before it). A unique prefix (7+ hex) works. Returns file content, so it takes the elevated read: the owner session, the admin token or an enrolled device token in `X-Agentbox-Admin-Token`, or loopback on a local hub.',
      successDescription: 'The diff',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(
      z.object({
        name: skillName,
        from: z
          .string()
          .regex(VERSION_RE, FROM_TO_MSG)
          .optional()
          .describe('Version (default: current, or the one before it)'),
        to: z
          .string()
          .regex(VERSION_RE, FROM_TO_MSG)
          .optional()
          .describe('Version (default: pending, else current)'),
      }),
    )
    .output(asReturned(z.record(z.string(), z.unknown()) as unknown as z.ZodType<SkillDiff>)),

  refresh: hubContract
    .route({
      method: 'POST',
      path: '/skills/{name}/refresh',
      tags: ['Skills'],
      summary: 'Re-fetch a git or marketplace skill',
      description:
        "The hub fetches the skill's upstream. A changed tree lands as `pending` under the `manual` policy (the git/marketplace default: the skill is behind until approved) or becomes current under `auto`, which syncs the running boxes behind on it. Body: `{allowFindings?}`. Answers `{name, status: up-to-date|pending|applied|blocked|failed|not-refreshable, from?, to?, commit?, reason?}`. Backs `agentbox skills refresh`.",
      successDescription: 'The outcome',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(z.object({ name: skillName, allowFindings: flag() }))
    .output(asReturned(z.record(z.string(), z.unknown()) as unknown as z.ZodType<RefreshOutcome>)),

  readMd: hubContract
    .route({
      method: 'GET',
      path: '/skills/{name}/skill-md',
      tags: ['Skills'],
      summary: "Read a version's SKILL.md",
      description:
        "A version's SKILL.md (default: current) and its file list, for the web editor. Returns content, so it takes the elevated read like `/diff`.",
      successDescription: 'SKILL.md and the file list',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(
      z.object({
        name: skillName,
        version: z
          .string()
          .regex(VERSION_RE, VERSION_MSG)
          .optional()
          .describe('Version (7 to 64 hex; default: current)'),
      }),
    )
    .output(asReturned(z.record(z.string(), z.unknown()) as unknown as z.ZodType<SkillMdRead>)),

  saveMd: hubContract
    .route({
      method: 'PUT',
      path: '/skills/{name}/skill-md',
      tags: ['Skills'],
      summary: 'Save SKILL.md as a new version',
      description:
        "Body `{content, base?, allowFindings?}`. The hub copies the `base` version's other files, swaps SKILL.md, checks the frontmatter (name matches, description present) and the secret scan, and stores the tree as a new `upload` version that becomes current; running boxes holding the skill sync. A `base` other than the current version is refused with `409 conflict` (the skill moved since the editor opened it), checked under the skill's lock. Without `base` the skill must not exist yet: a new skill with SKILL.md only. Answers the import result plus `findings`.",
      successDescription: 'Stored',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(
      z.object({
        name: skillName,
        content: z.string({ error: MD_BODY }).describe('The whole SKILL.md'),
        base: z
          .string({ error: MD_BASE })
          .regex(/^[0-9a-f]{64}$/, MD_BASE)
          .optional()
          .describe('The full version id the editor opened'),
        allowFindings: flag(),
      }),
    )
    .output(asReturned(z.record(z.string(), z.unknown()) as unknown as z.ZodType<SkillMdSaved>)),

  team: hubContract
    .route({
      method: 'POST',
      path: '/skills/{name}/team',
      tags: ['Skills'],
      summary: 'Move a skill into the team library',
      description:
        "A skill a person adds is their own: only the boxes they own get it. Called by an admin (or with the admin token), this moves it into the team library at once and every box gets it at its next sync, started now. Called by the skill's owner, it records a request (`teamRequest`) for an admin to approve with the same call. Anyone else gets `409 conflict` with `details.reason: owned`. Answers `{result: requested | published | unchanged, skill}`.",
      successDescription: 'Moved or requested',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(z.object({ name: skillName }))
    .output(z.object({ result: teamMoveSchema, skill: asReturned(skillSummarySchema) })),

  teamWithdraw: hubContract
    .route({
      method: 'DELETE',
      path: '/skills/{name}/team',
      tags: ['Skills'],
      summary: 'Withdraw or decline a team request',
      description:
        "Drops the skill's pending `teamRequest`: its owner withdraws it, or an admin declines it. The skill stays its owner's. Answers `{result: withdrawn | unchanged, skill}`.",
      successDescription: 'Withdrawn',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'conflict', 'backend_unavailable'),
    )
    .input(z.object({ name: skillName }))
    .output(z.object({ result: teamMoveSchema, skill: asReturned(skillSummarySchema) })),

  status: hubContract
    .route({
      method: 'GET',
      path: '/skill-status',
      tags: ['Skills'],
      summary: 'Pending skill updates and boxes behind',
      description:
        'What a badge needs in one call: `pending` (skills with an update waiting for approval, `{name, version}`) and `boxes` (live boxes holding something other than the current version, `{boxId, behind: [names]}`). Metadata only.',
      successDescription: 'The overview',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable'))
    .output(asReturned(z.record(z.string(), z.unknown()) as unknown as z.ZodType<SkillsStatus>)),

  machines: hubContract
    .route({
      method: 'GET',
      path: '/skill-machines',
      tags: ['Skills'],
      summary: 'Machines to compare the skills library with',
      description:
        "The hub's own machine (unless it is a deployed server) and the enrolled devices, each with whether its relay is connected now. `defaultId` is the one the skills page opens on.",
      successDescription: 'The machines',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable'))
    .output(
      asReturned(
        z.object({ machines: z.array(skillMachineSchema), defaultId: z.string().nullable() }),
      ),
    ),

  compare: hubContract
    .route({
      method: 'GET',
      path: '/skill-machines/{id}/compare',
      tags: ['Skills'],
      summary: 'Compare the skills library with a machine',
      description:
        "One row per skill name: `same | differs | local-only | hub-only | skipped`, or `unknown` (with `error`) when the machine could not be asked. It names the machine's paths, so it takes the owner auth of pull and send, except that a device may compare its own machine.",
      successDescription: 'The comparison',
    })
    .errors(apiErrors('unauthorized', 'forbidden', 'not_found', 'backend_unavailable'))
    .input(z.object({ id: machineId }))
    .output(asReturned(skillCompareSchema)),

  pull: hubContract
    .route({
      method: 'POST',
      path: '/skill-machines/{id}/pull',
      tags: ['Skills'],
      summary: 'Pull skills from a machine into the library',
      description: `"Pull to Hub": read each named skill off that machine and import it. A device confirms on its own side first. Answers \`{results: [{name, status: imported|unchanged|held|failed, version?, reason?}]}\`. ${OWNER_MACHINE}`,
      successDescription: 'Per-skill results',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'forbidden',
        'not_found',
        'conflict',
        'backend_unavailable',
      ),
    )
    .input(
      z.object({
        id: machineId,
        names: asReturned(z.array(z.string())),
        allowFindings: flag(),
      }),
    )
    .output(
      asReturned(
        z.record(z.string(), z.unknown()) as unknown as z.ZodType<{ results: PullResult[] }>,
      ),
    ),

  send: hubContract
    .route({
      method: 'POST',
      path: '/skill-machines/{id}/send',
      tags: ['Skills'],
      summary: 'Send library skills to a machine',
      description: `"Send to <machine>": install each named library skill at \`~/.agents/skills/<name>\` on that machine (plus a link for an agent that does not read it). A different local copy is replaced only with \`overwrite\`. A device confirms on its own side first. ${OWNER_MACHINE}`,
      successDescription: 'Per-skill results',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'forbidden',
        'not_found',
        'conflict',
        'backend_unavailable',
      ),
    )
    .input(
      z.object({
        id: machineId,
        names: asReturned(z.array(z.string())),
        overwrite: flag(),
      }),
    )
    .output(
      asReturned(
        z.record(z.string(), z.unknown()) as unknown as z.ZodType<{ results: SendResult[] }>,
      ),
    ),

  skips: hubContract
    .route({
      method: 'GET',
      path: '/skill-skips',
      tags: ['Skills'],
      summary: 'List skipped skills',
      description:
        'The skills marked "never sync", `{skipped: [{name, at}]}`. Keyed by name, so a name the library does not hold (a skill only on a PC) can be listed.',
      successDescription: 'The skipped names',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable'))
    .output(asReturned(skillSkipsSchema)),

  skip: hubContract
    .route({
      method: 'PUT',
      path: '/skill-skips/{name}',
      tags: ['Skills'],
      summary: 'Skip a skill (never sync it)',
      description:
        'Never synced again: not delivered to boxes (a running box that holds it drops it at its next skills sync, started now), not imported from a PC and not sent to one. Does not delete it from the library or a PC.',
      successDescription: 'The list after the write',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(z.object({ name: skillName }))
    .output(asReturned(skillSkipsSchema)),

  unskip: hubContract
    .route({
      method: 'DELETE',
      path: '/skill-skips/{name}',
      tags: ['Skills'],
      summary: 'Sync a skipped skill again',
      description: 'Boxes that pulled from this hub sync now, so a running box gets it back.',
      successDescription: 'The list after the write',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(z.object({ name: skillName }))
    .output(asReturned(skillSkipsSchema)),

  bindings: hubContract
    .route({
      method: 'GET',
      path: '/skill-bindings',
      tags: ['Skills'],
      summary: 'Read skill bindings',
      description:
        "The whole document `{schema, global, workspace, project, box}`, or with `scope` one scope's `{scope, scopeId?, bindings: {<skill>: include | exclude}}`.",
      successDescription: 'Bindings',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(z.object(bindingsScopeQuery))
    .output(
      asReturned(
        z.record(z.string(), z.unknown()) as unknown as z.ZodType<SkillBindingsDoc | ScopeBindings>,
      ),
    ),

  putBindings: hubContract
    .route({
      method: 'PUT',
      path: '/skill-bindings',
      inputStructure: 'detailed',
      tags: ['Skills'],
      summary: 'Change skill bindings in one scope',
      description:
        'Merges `{bindings: {<skill>: include | exclude | null}}` into the scope the query names (`null` clears, so the skill inherits from the next scope down). Scopes: global (no scopeId), workspace (16-hex id), project (repo key, e.g. github.com/owner/repo), box (box id). Most specific wins: box > project > workspace > global; a skill bound nowhere is in every box. A running box applies a change at its next skills sync.',
      successDescription: 'The scope after the write',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z.object({
        query: z.object(bindingsScopeQuery),
        body: asReturned(
          z.object({
            bindings: z.record(z.string(), z.enum(['include', 'exclude']).nullable()),
          }),
        ),
      }),
    )
    .output(asReturned(z.record(z.string(), z.unknown()) as unknown as z.ZodType<ScopeBindings>)),

  resolve: hubContract
    .route({
      method: 'GET',
      path: '/skill-bindings/resolve',
      tags: ['Skills'],
      summary: 'Preview the skill set of a box',
      description:
        "The library skills (or, with `kind=mcp`, the enabled MCP servers, each with its `placement`) a box would get from the bindings alone (before create flags), each with `included` and `from` (box | project | workspace | global | default). Only team entries and the owner's own are listed; the rows are under `skills` for both kinds. `repo` is a git remote URL keyed on the hub; `projectKey` is a repo key computed by the caller and wins over it. `library: false` means the library was never seeded.",
      successDescription: 'Preview',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z.object({
        kind: bindingsScopeQuery.kind,
        repo: z.string().optional().describe('Git remote URL of the project (keyed on the hub)'),
        projectKey: z
          .string()
          .optional()
          .describe('Repo key computed by the caller (wins over `repo`)'),
        workspaceId: z.string().optional().describe('Workspace id'),
        boxId: z.string().optional().describe('Box id, for box bindings'),
        ownerUserId: z
          .string()
          .optional()
          .describe(
            "The box's owner: their own skills join the team ones. Default: the caller's person (no one's own skills on a hub without users).",
          ),
      }),
    )
    .output(asReturned(z.record(z.string(), z.unknown()) as unknown as z.ZodType<SkillSetPreview>)),
};

/** The shapes the hand-written document names, so the generated `$ref`s keep those names. */
export const skillsCommonSchemas = {
  SkillsListing: { schema: skillsListingSchema },
  SkillSummary: { schema: skillSummarySchema },
  SkillMachine: { schema: skillMachineSchema },
  SkillCompare: { schema: skillCompareSchema },
  SkillSkips: { schema: skillSkipsSchema },
};
