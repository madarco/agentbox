// System: what this hub is and what it is set up with. The build and its bake
// status, liveness, the agent and provider catalogs and provider setup, the
// remote-docker hosts, fleet prune, the custody manifest, and the git settings
// (committer identity, GitHub access and accounts). Served at /api/v1/... and
// /api/rpc/system/*.
//
// Every output, and the bodies the backend parses itself, go through
// `asReturned`: these payloads pass through from other packages, files and
// control boxes, and the wire keeps their own key order and keys. The input
// schemas the hub validates carry the hand-written guards' own messages, since
// a validation failure answers `invalid_request` with the first issue's message.
import { z } from 'zod';
import { asReturned } from './as-returned.js';
import { hubContract, NO_SECURITY } from './base.js';
import { describe as describeMini } from 'zod/mini';
import { apiErrors } from './errors.js';
import {
  BODY_OBJECT,
  credentialFieldsInput,
  gitEmailInput,
  gitNameInput,
  HOST_ALIAS_RE,
  hostAliasInput,
  hostSshInput,
  jsonObjectBody,
} from './forms.js';

const isoDate = z.iso.datetime();

// ── messages of the hand-written guards ──

const optionalString = (field: string) =>
  z.string({ error: `${field} must be a string` }).optional();
const optionalBool = (field: string) =>
  z.boolean({ error: `${field} must be a boolean` }).optional();
const nonBlank = (s: string) => s.trim().length > 0;

/** Agents a base can be baked with (mirrors @agentbox/core's bakeable agents). */
export const BAKEABLE_AGENTS = ['claude', 'codex', 'opencode', 'pi', 'antigravity'] as const;

export { HOST_ALIAS_RE };
/** A private key large enough to be one, small enough not to be an upload. */
const MAX_IDENTITY_BYTES = 16 * 1024;

const PROVIDER_ID_DESCRIPTION =
  'Provider name. Built-ins are docker, daytona, hetzner, vercel, e2b, digitalocean, remote-docker; a provider registered with `agentbox plugin add` uses its own name.';

// ── shapes ──

const okSchema = z.object({ ok: z.literal(true) });
const jobSchema = z.object({ jobId: z.string() });

export const healthSchema = z.object({
  ok: z.literal(true),
  apiVersion: z.string(),
  version: z.string().describe('The CLI version this hub runs; `dev` from a source tree'),
  profile: z.string(),
});

export const agentSchema = z.object({
  id: z
    .string()
    .describe(
      'Canonical agent id, as accepted by `agent` on POST /boxes. Open-ended: the built-ins are claude | codex | opencode | pi, plus whatever is registered.',
    ),
  label: z.string().describe('Display name; falls back to the id.'),
  installed: z
    .boolean()
    .optional()
    .describe(
      "This machine holds the agent's config dir or a saved AgentBox login. Absent when the hub has no host to answer for.",
    ),
  surface: z
    .enum(['tui', 'service'])
    .optional()
    .describe(
      'What the agent IS: `tui` is a session you attach to, `service` is a daemon the box hosts (published on the box web URL, nothing to attach to). A `service` agent creates an always-on box unless `opts.persistent` says otherwise. Absent when the hub has no host to answer for; treat that as unknown, not as `tui`.',
    ),
});
export type AgentInfo = z.infer<typeof agentSchema>;

const baseStatusSchema = z.enum(['fresh', 'stale', 'unprepared', 'unknown']);

const bakeDiffSchema = z
  .object({
    hasManifest: z.boolean(),
    liveUnavailable: z
      .boolean()
      .optional()
      .describe(
        'A manifest exists but the current hashes could not be computed, so no diff is possible. Distinct from hasManifest:false, where a re-bake would help.',
      ),
    changed: z.array(z.object({ rel: z.string(), from: z.string(), to: z.string() })).optional(),
    added: z.array(z.string()).optional(),
    removed: z.array(z.string()).optional(),
  })
  .describe(
    'Which files differ, when baseStatus is stale. hasManifest:false means the base was baked before per-file manifests were recorded, so no diff is possible without a re-bake.',
  );

const sizeOptionSchema = z.object({ key: z.string(), label: z.string() });

export const providerSchema = z
  .object({
    id: z
      .string()
      .describe(
        'Built-ins are docker, daytona, hetzner, vercel, e2b, digitalocean, remote-docker; a registered plugin uses its own name.',
      ),
    label: z.string(),
    configured: z.boolean().describe('Base image baked (usable for create) on this host.'),
    hasCredentials: z
      .boolean()
      .optional()
      .describe(
        'Credentials present (docker: always true). Can be true while not yet configured (baked).',
      ),
    jobId: z
      .string()
      .optional()
      .describe('Id of an in-flight bake (prepare) job for this provider, if any.'),
    reason: z.string().optional(),
    kind: z.enum(['local', 'cloud']).optional(),
    credentials: z
      .object({
        envKeys: z
          .array(z.string())
          .readonly()
          .describe(
            'secrets.env key NAMES whose presence means configured. Values are never read.',
          ),
        fields: z
          .array(
            z.object({
              key: z.string(),
              label: z.string(),
              optional: z.boolean().optional(),
              secret: z.boolean().optional().describe('Absent means secret — mask it.'),
              hint: z.string().optional(),
            }),
          )
          .readonly(),
      })
      .optional()
      .describe('What "configured credentials" means, and the form to prompt with.'),
    bake: z
      .object({
        required: z
          .boolean()
          .describe(
            'false = the base self-heals on create (docker), so a missing base is a slow first create, not a blocked one.',
          ),
        approxMinutes: z.string(),
        createProgressSteps: z
          .number()
          .int()
          .optional()
          .describe('Typical streamed create-log line count, for client progress pacing.'),
        bakeProgressSteps: z.number().int().optional(),
      })
      .optional(),
    capabilities: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        'All DECLARED, not inferred from method presence. pauseSemantics "stop" means pause powers the box off — relabel the control, do not hide it.',
      ),
    sizes: z
      .array(sizeOptionSchema)
      .readonly()
      .optional()
      .describe(
        'Sizes to offer in a create picker, most-modest first. Each key is a literal --size value for THIS backend; there is no cross-provider grammar. Absent = the provider has no size knob (docker).',
      ),
    sizeHint: z
      .string()
      .optional()
      .describe(
        'Placeholder for a free-text size. Its PRESENCE is what says `sizes` is an open list — offer a custom-value field only when there is a hint for it.',
      ),
    sizeAppliesAt: z
      .enum(['create', 'bake'])
      .optional()
      .describe(
        'bake = the size is fixed when the base is baked and rejected per-create (daytona, e2b), so a change must go through POST /providers/{id}/prepare with { size, force: true } first. Absent = create. POST /providers/{id}/size-check says whether a SPECIFIC size needs that.',
      ),
    regions: z
      .array(
        z.object({
          key: z.string(),
          label: z.string(),
          sizes: z
            .array(sizeOptionSchema)
            .readonly()
            .optional()
            .describe(
              "Sizes to offer when this region is chosen, replacing the provider's `sizes`. The first entry is the region's default size. Absent = the provider's `sizes` and default apply.",
            ),
        }),
      )
      .readonly()
      .optional()
      .describe(
        'Locations to offer in a create picker, most common first. Each key is a literal --location value for THIS backend; there is no cross-provider grammar. Absent = the provider has no location knob. A picker defaults to sending no location, never to regions[0]; a chosen one goes as opts.location with opts.locationPinned: true.',
      ),
    regionHint: z
      .string()
      .optional()
      .describe(
        'Placeholder for a free-text location. Its PRESENCE is what says `regions` is an open list — offer a custom-value field only when there is a hint for it.',
      ),
    baseStatus: baseStatusSchema
      .optional()
      .describe('Only when ?freshness=1. stale = re-bake wanted; unknown = could not verify.'),
    baseStaleReason: z.string().optional(),
    bakeDiff: bakeDiffSchema.optional(),
    origin: z
      .enum(['local', 'hub'])
      .optional()
      .describe(
        'hub = this row came from a remote control box, which is where its boxes are created.',
      ),
    hubUrl: z.string().optional(),
    default: z
      .boolean()
      .optional()
      .describe(
        "true on the one row this hub's own `box.provider` names (a `docker:<alias>` row with ?hosts=expand); absent elsewhere. A create picker with nothing better to go on opens here, else on the first configured row.",
      ),
  })
  .describe(
    'A provider plus its declarative descriptor (the built-in table, or ~/.agentbox/plugins.json for a community provider). Clients should render from it rather than hardcoding provider names.',
  );
export type ProviderInfo = z.infer<typeof providerSchema>;

export const providerBakeSchema = z.object({
  id: z.string(),
  label: z.string(),
  baked: z.boolean(),
  fingerprint: z
    .string()
    .optional()
    .describe('Short (12-char) build-context fingerprint of the baked base'),
  cliVersion: z.string().optional(),
  bakedAt: z.string().optional(),
  imageRef: z.string().optional(),
  baseStatus: baseStatusSchema.optional(),
  baseStaleReason: z.string().optional(),
  bakeDiff: bakeDiffSchema.optional(),
  origin: z.enum(['local', 'hub']).optional(),
  hubUrl: z.string().optional(),
});

export const systemSchema = z.object({
  hub: z.object({
    version: z.string().nullable(),
    commit: z.string().nullable(),
    profile: z.string(),
    apiVersion: z.string(),
  }),
  build: z.object({
    version: z.string().nullable(),
    channel: z.string().nullable().describe('stable | nightly | source (<ref>)'),
    build: z.string().nullable().describe('Human build line, e.g. @madarco/agentbox@0.28.0 (npm)'),
  }),
  deploy: z
    .object({
      provider: z.string().optional(),
      url: z.string().optional(),
      publicUrl: z.string().optional(),
      tunnel: z.string().optional(),
      autostart: z.boolean().optional(),
      port: z.number().optional(),
      bind: z.string().optional(),
    })
    .nullable()
    .describe('Present only when this machine is an exposed/deployed control box.'),
  providers: z.array(providerBakeSchema),
  hostCarried: z
    .array(
      z.object({
        agent: z.string(),
        label: z.string(),
        hostPath: z.string(),
        kind: z.enum(['skills', 'config', 'identity']),
        skills: z.array(z.string()).optional(),
      }),
    )
    .describe(
      'Agent configs, skills and identity files THIS machine hands to a box. Present-only: a path absent here is one a box will not receive.',
    ),
  boxImage: z
    .object({
      registry: z.string(),
      pullTag: z.string().optional(),
      stampedFingerprint: z.string().optional(),
      imageRef: z.string().optional(),
      bakedAt: z.string().optional(),
    })
    .nullable()
    .describe(
      'Box-image resolution: the registry, the exact fingerprint-tag this host pulls, and what it last stamped.',
    ),
});
export type SystemInfo = z.infer<typeof systemSchema>;

export const openTargetsSchema = z.object({
  supported: z.boolean(),
  targets: z
    .record(
      z.string(),
      z.object({
        available: z.boolean(),
        reason: z.string().optional(),
        providers: z.array(z.string()).optional(),
      }),
    )
    .nullable(),
});

const pruneGeneralSchema = z.object({
  kind: z.literal('general'),
  result: z.object({
    removedRecords: z.array(z.string()).optional(),
    removedContainers: z.array(z.string()).optional(),
    removedVolumes: z.array(z.string()).optional(),
    removedSnapshotDirs: z.array(z.string()).optional(),
    removedBoxDirs: z.array(z.string()).optional(),
    removedCheckpointImages: z.array(z.string()).optional(),
    dryRun: z.boolean(),
  }),
  projectConfigs: z.array(z.string()),
});
const pruneCloudSchema = z.object({
  kind: z.literal('cloud'),
  provider: z.string(),
  dryRun: z.boolean(),
  orphans: z.array(
    z.object({
      sandboxId: z.string(),
      name: z.string().optional(),
      state: z.string().optional(),
      createdAt: z.string().optional(),
    }),
  ),
  deleted: z.number(),
  failed: z.number(),
  reaped: z
    .number()
    .describe('Control-box registrations reaped for the deleted sandboxes (0 on a dry run).'),
});
export const pruneResultSchema = z
  .union([pruneGeneralSchema, pruneCloudSchema])
  .describe(
    'The prune outcome — discriminated by `kind`: `general` (docker sweep), `cloud` (untracked cloud sandboxes).',
  );

export const remoteDockerHostSchema = z.object({
  alias: z.string(),
  ssh: z.string(),
  baked: z.boolean(),
  bakedImageRef: z.string().optional(),
  default: z.boolean(),
  managedKey: z
    .boolean()
    .optional()
    .describe('This hub holds its own key for the host: it was shared with it by another machine.'),
});

export const custodyEntrySchema = z
  .object({
    path: z.string().describe('Custody-relative path, e.g. agents/claude/.credentials.json'),
    size: z.number(),
    sha256: z.string().describe('Hex sha256 of the stored bytes'),
    mode: z.number().describe('POSIX mode of the stored value'),
    updatedAt: z.string().describe('ISO timestamp of the last write'),
  })
  .describe('One stored item — metadata only; the value bytes are never returned.');

const custodySchema = z.object({
  enabled: z.boolean().describe('false only when this hub has no custody store wired'),
  entries: z.array(custodyEntrySchema),
});

export const gitIdentitySchema = z.object({
  name: gitNameInput,
  email: gitEmailInput,
});
const gitIdentitySettingSchema = z.object({
  identity: gitIdentitySchema.nullable(),
  unchanged: z.literal(true).optional(),
});

export const boxInstructionsSchema = z.object({
  text: z.string().nullable().describe('The Markdown, or null when there is none.'),
  scope: z
    .enum(['user', 'hub'])
    .describe(
      "`user`: the caller's own (a hub with users). `hub`: the one text of a hub without users.",
    ),
  maxBytes: z.number().int().describe('The size cap, in UTF-8 bytes (16384).'),
});
export type BoxInstructionsView = z.infer<typeof boxInstructionsSchema>;

const gitAccessSchema = z.object({
  mode: z.enum(['local', 'gh', 'app']),
  host: z.string().describe('`github.com` unless `GH_HOST` is set.'),
  login: z.string().optional(),
  tokenPresent: z.boolean().optional().describe('`gh` mode only.'),
  tokenRejected: z.literal(true).optional().describe('`gh` mode only.'),
  app: z
    .object({
      id: z.string(),
      name: z.string().optional(),
      slug: z.string().optional(),
      url: z.string().optional(),
      owner: z.string().optional(),
      installations: z
        .array(z.object({ account: z.string(), repositories: z.enum(['all', 'selected']) }))
        .optional(),
    })
    .optional(),
  error: z.string().optional(),
});

export const gitAccountSchema = z.object({
  host: z.string(),
  login: z.string(),
  owners: z.array(z.string()),
  source: z.enum(['device', 'token', 'gh-user', 'hub-default']),
  addedAt: isoDate,
  lastCheck: z
    .object({
      at: isoDate,
      ok: z.boolean(),
      login: z.string().optional(),
      error: z.string().optional(),
    })
    .optional(),
});

export const gitAccountCheckSchema = z.object({
  host: z.string(),
  login: z.string(),
  scopes: z.array(z.string()),
  overbroad: z.array(z.string()),
  access: z.array(z.object({ repo: z.string(), ok: z.boolean(), status: z.number().int() })),
  warnings: z.array(z.string()),
});

export const gitAccountAddResultSchema = z.object({
  account: gitAccountSchema,
  check: gitAccountCheckSchema,
  warnings: z.array(z.string()),
  moved: z.array(z.object({ owner: z.string(), from: z.string() })),
});

const gitAccountLoginSchema = z.object({
  session: z.string(),
  host: z.string(),
  owners: z.array(z.string()),
  state: z.enum(['starting', 'waiting', 'saving', 'done', 'error', 'cancelled']),
  userCode: z.string().optional(),
  url: z.string().optional(),
  result: gitAccountAddResultSchema.optional(),
  error: z.string().optional(),
  startedAt: isoDate,
  updatedAt: isoDate,
  expiresAt: isoDate,
});

/** The shapes the hand-written document names, for `commonSchemas`. */
export const systemCommonSchemas = {
  Agent: { schema: agentSchema },
  Provider: { schema: providerSchema },
  ProviderBake: { schema: providerBakeSchema },
  CustodyEntry: { schema: custodyEntrySchema },
  GitIdentity: { schema: gitIdentitySchema },
  GitAccount: { schema: gitAccountSchema },
  GitAccountCheck: { schema: gitAccountCheckSchema },
  GitAccountAddResult: { schema: gitAccountAddResultSchema },
};

// ── inputs ──

const CONN_HOST = 'connection.host is required when connection is given';
const CONN_USER = 'connection.user must be a non-empty string';
const CONN_PORT = 'connection.port must be a port number';
const IDENTITY = 'identity must be a PEM-encoded private key';

export const hostAddSchema = z
  .object(
    {
      alias: hostAliasInput,
      ssh: hostSshInput.check(describeMini('an ~/.ssh/config alias or [user@]host[:port]')),
      default: optionalBool('default'),
      connection: z
        .object(
          {
            host: z
              .string({ error: CONN_HOST })
              .refine(nonBlank, CONN_HOST)
              .refine((h) => !/[@/\s]/.test(h.trim()), 'connection.host must be a hostname or IP'),
            user: z.string({ error: CONN_USER }).refine(nonBlank, CONN_USER).optional(),
            port: z
              .number({ error: CONN_PORT })
              .int(CONN_PORT)
              .min(1, CONN_PORT)
              .max(65535, CONN_PORT)
              .optional(),
          },
          { error: 'connection must be an object' },
        )
        .optional()
        .describe(
          'The `ssh -G` expansion of `ssh`, for a host shared by another machine (an ~/.ssh/config alias means nothing here).',
        ),
      identity: z
        .string({ error: IDENTITY })
        .refine((k) => k.includes('PRIVATE KEY'), IDENTITY)
        .refine(
          (k) => new TextEncoder().encode(k).length <= MAX_IDENTITY_BYTES,
          'identity is too large to be a private key',
        )
        .optional()
        .describe(
          'PEM of the private key this hub dials the host with. Needs `connection`; never stored in the registry, never echoed back.',
        ),
    },
    jsonObjectBody,
  )
  .refine(
    (b) => b.identity === undefined || b.connection !== undefined,
    'identity requires connection (send the ssh -G expansion)',
  );

/** Provider-specific credential fields; each provider's setter checks its own. */
const credentialsBodySchema = credentialFieldsInput.check(
  describeMini(
    'Provider-specific fields, e.g. { apiKey } (e2b), { token } (hetzner), { apiKey } or { jwtToken, projectId } (daytona), { token, teamId?, projectId? } (vercel).',
  ),
);

export const sizeCheckBodySchema = z
  .object(
    {
      size: optionalString('size').describe(
        'A literal --size value for this provider (e.g. cx43, 4, 4-8-10). Opaque here — the provider parses it. Optional when `location` is given (empty = the configured default size).',
      ),
      location: optionalString('location').describe(
        'A literal --location value for this provider (e.g. hel1, fra1, eu). One of size / location is required.',
      ),
      agent: optionalString('agent').describe(
        "The create's agent (e.g. claude). With a location, picks the snapshot the create would boot (the agent's baked variant, else the base), whose regions and disk are checked. Absent or `none` = the base.",
      ),
      projectId: optionalString('projectId').describe(
        "The create's project (GET /projects id). With an empty size, the project's configured size is the one checked, as the create would use it. Absent = this hub's global config.",
      ),
    },
    jsonObjectBody,
  )
  .refine(
    (b) => b.size !== undefined || Boolean(b.location?.trim()),
    'size or location is required',
  );

const AGENT_SETTINGS = 'agentSettings must be an object of {agent: {key: string|boolean}}';
const AGENTS = 'agents must be an array of strings';

export const prepareBodySchema = z
  .object(
    {
      force: optionalBool('force'),
      agentSettings: z
        .record(
          z.string(),
          z.record(z.string(), z.union([z.string(), z.boolean()], { error: AGENT_SETTINGS }), {
            error: AGENT_SETTINGS,
          }),
          { error: AGENT_SETTINGS },
        )
        .optional()
        .describe(
          'Per-agent settings for the bake, keyed by agent id (e.g. {"claude":{"install":"npm"}}). Which keys an agent declares is runtime data - see `agentbox config list`.',
        ),
      agents: z
        .array(z.string({ error: AGENTS }), { error: AGENTS })
        .refine(
          (a) => a.every((x) => (BAKEABLE_AGENTS as readonly string[]).includes(x)),
          `agents must each be one of ${BAKEABLE_AGENTS.join(', ')}`,
        )
        .optional()
        .describe('Agents to bake into the base. Omitted/empty bakes an agentless base.'),
      build: optionalBool('build'),
      size: optionalString('size'),
      location: optionalString('location'),
      name: optionalString('name'),
    },
    { error: BODY_OBJECT },
  )
  .nullable()
  .optional();

export const pruneBodySchema = z
  .object(
    {
      provider: optionalString('provider').describe(
        'Cloud provider to prune; omit (or `docker`) for the local docker sweep.',
      ),
      all: optionalBool('all').describe('docker: also remove orphan per-project config dirs.'),
      dryRun: optionalBool('dryRun').describe(
        'Report what would be removed without removing anything.',
      ),
    },
    { error: BODY_OBJECT },
  )
  .nullable()
  .optional();

const ownersSchema = z.array(z.string());
const hostField = z.string().optional().describe('Default `github.com`.');

const providerParams = z.object({ id: z.string().describe(PROVIDER_ID_DESCRIPTION) });

// ── one-time prompts (the GitHub star, the anonymous benchmark) ──

export const hubPromptsSchema = z
  .object({
    star: z
      .boolean()
      .describe(
        'Show "Star AgentBox on GitHub?": 30 minutes after this hub first ran, until someone answers it here, in the CLI or in the tray (`~/.agentbox/star-prompt.json` on the hub machine). Only for an owner or admin.',
      ),
    bench: z
      .boolean()
      .describe(
        "Show the offer to share the anonymous benchmark: a day after this hub first ran, while the star prompt is not showing, until `bench.share` is set in the hub machine's global config. Only for an owner or admin.",
      ),
  })
  .describe('Which one-time prompts the web UI shows the caller now.');
export type HubPrompts = z.infer<typeof hubPromptsSchema>;

export const answerPromptBodySchema = z.object(
  {
    prompt: z.enum(['star', 'bench'], { error: 'prompt must be "star" or "bench"' }),
    answer: z.enum(['yes', 'no'], { error: 'answer must be "yes" or "no"' }),
  },
  { error: 'body must be {prompt, answer}' },
);

// ── routes ──

const SYSTEM = ['System'];
const PROVIDERS = ['Providers'];
const HOSTS = ['Hosts'];
const ACCOUNTS = ['Accounts'];

export const systemContract = {
  info: hubContract
    .route({
      method: 'GET',
      path: '/system',
      tags: SYSTEM,
      summary: 'Get hub build + provider bake status',
      description:
        'Answers "what is running here, and do I need to re-bake?": hub version + channel + build source, the deploy record (when this machine is an exposed/deployed control box), each base provider’s baked fingerprint and freshness (`baseStatus` `stale` = re-bake), and the box-image build-context manifest. Freshness is populated only on the in-process host topology (like GET /providers?freshness=1).',
      successDescription: 'System info',
    })
    .errors(apiErrors('unauthorized'))
    .output(asReturned(systemSchema)),

  health: hubContract
    .meta({ access: 'public' })
    .route({
      method: 'GET',
      path: '/health',
      tags: SYSTEM,
      summary: 'Get liveness + API version',
      successDescription: 'OK',
      spec: NO_SECURITY,
    })
    .output(asReturned(healthSchema)),

  agents: hubContract
    .route({
      method: 'GET',
      path: '/agents',
      tags: ['Agents'],
      summary: 'List coding agents',
      description:
        "The agents a picker should offer, from the agent registry (so an agent registered with `agentbox agent add` is included). `installed` reports whether THIS machine holds the agent's config directory or an AgentBox-saved login for it; it is a hint for what to offer first, not a gate — an agent installs on demand inside a box. Omitted when the hub cannot answer for a host (the hosted plane), which clients read as unknown rather than as false.",
      successDescription: 'Agents',
    })
    .errors(apiErrors('unauthorized'))
    .output(asReturned(z.object({ agents: z.array(agentSchema) }))),

  openTargets: hubContract
    .route({
      method: 'GET',
      path: '/open-targets',
      tags: ['Box services'],
      summary: 'Which host apps this hub can open a box in',
      description:
        'Reports whether the hub can launch host GUI apps (`supported` — true only on a localhost hub on macOS) and, if so, which of Codex/Herdr/cmux/VS Code/iTerm2 are installed plus their provider eligibility. Backs the box detail page "Apps" launchers.',
      successDescription: 'Open targets',
    })
    .errors(apiErrors('unauthorized'))
    .output(asReturned(openTargetsSchema)),

  prompts: hubContract
    .route({
      method: 'GET',
      path: '/prompts',
      tags: SYSTEM,
      summary: 'Which one-time prompts to show',
      description:
        'The GitHub star prompt and the anonymous benchmark offer, each shown once per hub. The hub machine holds the answers, so a deployed hub asks again whatever this computer answered.',
      successDescription: 'Prompts due now',
    })
    .errors(apiErrors('unauthorized'))
    .output(hubPromptsSchema),

  answerPrompt: hubContract
    .route({
      method: 'POST',
      path: '/prompts/answer',
      tags: SYSTEM,
      summary: 'Answer a one-time prompt',
      description:
        "Either answer settles a prompt for good. `star`: records the answer in `~/.agentbox/star-prompt.json`, which the CLI and the tray read too (the page opens GitHub itself on yes). `bench`: writes `bench.share` `on` or `off` to the hub machine's global config, as `PUT /perf/share` does. Owner or admin only. Returns the prompts due after it.",
      successDescription: 'Prompts due now',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'internal'))
    .input(answerPromptBodySchema)
    .output(hubPromptsSchema),

  prune: hubContract
    .route({
      method: 'POST',
      path: '/prune',
      tags: ['Fleet'],
      summary: 'Prune orphan boxes and resources',
      description:
        'Without a provider (or provider `docker`) it reaps orphan docker records, containers, volumes, snapshot/box dirs — and, with `all`, orphan project configs. With a cloud provider it enumerates untracked sandboxes and (when not a `dryRun`) deletes them AND reaps their control-box registrations. Durable project checkpoints are always left intact. Backs `agentbox prune`.',
      successDescription: 'Prune result',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'conflict', 'backend_unavailable'))
    .input(pruneBodySchema)
    .output(asReturned(pruneResultSchema)),

  providers: {
    list: hubContract
      .route({
        method: 'GET',
        path: '/providers',
        tags: PROVIDERS,
        summary: 'List sandbox providers',
        description:
          'With credential + baked status on this host. `?freshness=1` adds base-image staleness (`baseStatus`, `baseStaleReason`, `bakeDiff`); `?hosts=expand` lists each registered remote-docker host as its own `docker:<alias>` row (create pickers). Both need the in-process host backend and are ignored without it.',
        successDescription: 'Providers',
      })
      .errors(apiErrors('unauthorized'))
      .input(
        asReturned(
          z.object({
            freshness: z.literal('1').optional().describe('Add base-image freshness.'),
            hosts: z
              .literal('expand')
              .optional()
              .describe('One `docker:<alias>` row per registered remote-docker host.'),
          }),
        ),
      )
      .output(asReturned(z.object({ providers: z.array(providerSchema) }))),

    credentials: hubContract
      .route({
        method: 'POST',
        path: '/providers/{id}/credentials',
        inputStructure: 'detailed',
        tags: PROVIDERS,
        summary: "Set a provider's credentials",
        description:
          'API keys/tokens, validated then saved to secrets.env. Never echoes secret values.',
        successDescription: 'Saved',
      })
      .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
      .input(z.object({ params: providerParams, body: credentialsBodySchema }))
      .output(okSchema),

    sizeCheck: hubContract
      .route({
        method: 'POST',
        path: '/providers/{id}/size-check',
        inputStructure: 'detailed',
        tags: PROVIDERS,
        summary: 'Would a box created at this size (and location) actually get it?',
        description:
          "Most backends apply a size per create and answer false. Daytona and e2b fix CPU/memory when the base is baked and discard anything else, so they answer true with the reason to show. Lets a create form re-bake only when the size really differs from the baked one. With a `location`, also asks the provider's live catalog whether that size exists there (hetzner server types, DigitalOcean sizes, the regions a daytona base snapshot is in) and answers `offered`; an empty size means the configured default, which is the case worth catching (hetzner's default cx23 is EU-only). Advisory: an unresolvable provider or a backend with no opinion answers false and omits `offered`.",
        successDescription: 'Verdict',
      })
      .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
      .input(z.object({ params: providerParams, body: sizeCheckBodySchema }))
      .output(
        asReturned(
          z.object({
            rebakeRequired: z
              .boolean()
              .describe(
                'true = a plain create would discard this size; bake first with POST /providers/{id}/prepare { size, force: true }. `force` matters: a size change does not move the build-context fingerprint, so without it the bake is a no-op.',
              ),
            reason: z
              .string()
              .optional()
              .describe("Why, in the provider's own words. Only when rebakeRequired."),
            offered: z
              .boolean()
              .optional()
              .describe(
                'Only when a location was asked about and the provider has a live catalog: whether a box of this size can be created there. Absent = nothing to say.',
              ),
            offeredReason: z
              .string()
              .optional()
              .describe('Why not, and what is offered there instead. Only when offered is false.'),
          }),
        ),
      ),

    prepare: hubContract
      .route({
        method: 'POST',
        path: '/providers/{id}/prepare',
        inputStructure: 'detailed',
        successStatus: 202,
        tags: PROVIDERS,
        summary: "Bake a provider's base image",
        description: 'Async — returns a job id. Progress streams over GET /jobs/{id}/logs.',
        successDescription: 'Bake enqueued',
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
      .input(z.object({ params: providerParams, body: prepareBodySchema }))
      .output(jobSchema),
  },

  hosts: {
    list: hubContract
      .route({
        method: 'GET',
        path: '/hosts',
        tags: HOSTS,
        summary: 'List remote-docker host aliases',
        description: 'Each with its SSH connection and baked/default state.',
        successDescription: 'Hosts',
      })
      .errors(apiErrors('unauthorized', 'backend_unavailable'))
      .output(asReturned(z.object({ hosts: z.array(remoteDockerHostSchema) }))),

    add: hubContract
      .route({
        method: 'POST',
        path: '/hosts',
        successStatus: 201,
        tags: HOSTS,
        summary: 'Register a remote-docker host alias',
        description:
          'Probes the host (ssh + docker) before saving. Does not bake the image (builds on first create). `default` also pins box.remoteDockerHost. A host shared by another machine carries `connection` (its `ssh -G` expansion) and `identity` (a key minted for this hub); the probe then runs with that key.',
        successDescription: 'Registered',
      })
      .errors(apiErrors('invalid_request', 'unauthorized', 'conflict', 'backend_unavailable'))
      .input(hostAddSchema)
      .output(okSchema),

    remove: hubContract
      .route({
        method: 'DELETE',
        path: '/hosts/{alias}',
        tags: HOSTS,
        summary: 'Forget a remote-docker host alias',
        description:
          'Drops the alias + baked-image record + default. Local record only. Returns boxes created against it (now unreachable).',
        successDescription: 'Removed',
      })
      .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'backend_unavailable'))
      .input(z.object({ alias: z.string() }))
      .output(asReturned(z.object({ ok: z.literal(true), boxesAffected: z.array(z.string()) }))),

    bake: hubContract
      .route({
        method: 'POST',
        path: '/hosts/{alias}/bake',
        successStatus: 202,
        tags: HOSTS,
        summary: 'Bake the box image on a host',
        description:
          'Async — returns a job id. Progress streams over GET /jobs/{id}/logs (pull from GHCR is fast; a registry-miss build is slow).',
        successDescription: 'Bake enqueued',
      })
      .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'backend_unavailable'))
      .input(z.object({ alias: z.string() }))
      .output(jobSchema),
  },

  custody: {
    list: hubContract
      .route({
        method: 'GET',
        path: '/custody',
        tags: ['Custody'],
        summary: 'List the custody manifest (metadata only)',
        description:
          "What the hub holds so a box created from either side is usable from both: agent credentials, project seeds, provider bake records, and per-box SSH keys. Returns paths, hashes, sizes and mtimes ONLY — value bytes never leave the box (same contract as `agentbox hub custody list`). Optional `?prefix=` scopes the listing to a custody scope (`agents` | `projects` | `prepared` | `boxes` | `skills` | `users` | `orgs`) or a `scope/subject`. On a hub with users, `agents/<agent>/<file>` is the caller's own login: their slot is listed under those names, and another person's shows as `users/<id>/...`.",
        successDescription: 'Custody manifest',
      })
      .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden'))
      .input(
        asReturned(
          z.object({
            prefix: z
              .string()
              .optional()
              .describe('A custody scope or scope/subject, e.g. `agents` or `boxes/box-abc`.'),
          }),
        ),
      )
      .output(asReturned(custodySchema)),
  },

  settings: {
    gitIdentity: hubContract
      .route({
        method: 'GET',
        path: '/settings/git-identity',
        tags: ACCOUNTS,
        summary: 'The committer identity for boxes built with no PC behind them',
        description:
          "`git.identity.name` / `git.identity.email` from this machine's global config: the identity a box gets when its create carries no `opts.gitIdentity` (a web-UI or tray create). `identity` is null when unset (or only half set); such a box then takes the hub machine's own git config, else a generic agentbox identity.",
        successDescription: 'The default identity',
      })
      .errors(apiErrors('unauthorized', 'backend_unavailable'))
      .output(asReturned(gitIdentitySettingSchema)),

    setGitIdentity: hubContract
      .route({
        method: 'PUT',
        path: '/settings/git-identity',
        tags: ACCOUNTS,
        summary: 'Set the committer identity for boxes built with no PC behind them',
        description:
          'Writes both keys, or clears both with `identity: null`. With `ifUnset: true` an identity already set is kept and the answer carries `unchanged: true` (the CLI offers its identity this way when it logs in to a hub). Existing boxes are not touched.',
        successDescription: 'The identity now in force',
      })
      .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
      .input(
        asReturned(
          z.object({ identity: gitIdentitySchema.nullable(), ifUnset: z.boolean().optional() }),
        ),
      )
      .output(asReturned(gitIdentitySettingSchema)),

    boxInstructions: hubContract
      .route({
        method: 'GET',
        path: '/settings/box-instructions',
        tags: ACCOUNTS,
        summary: 'Your own box instructions',
        description:
          "The Markdown appended to the system prompt of every agent (claude's `/etc/claude-code/CLAUDE.md`, codex's `developer_instructions`, opencode's `instructions`, a pi extension, openclaw's box facts) in every box you own, under `## Your own instructions`, after the provider's text. On a hub with users it is the caller's own (the API key, the hub token and a device with no owner act for the hub's first owner); a hub without users has one.",
        successDescription: 'Your instructions',
      })
      .errors(apiErrors('unauthorized', 'not_found'))
      .output(asReturned(boxInstructionsSchema)),

    setBoxInstructions: hubContract
      .route({
        method: 'PUT',
        path: '/settings/box-instructions',
        tags: ACCOUNTS,
        summary: 'Set your own box instructions',
        description:
          'Plain text (Markdown), at most 16 KiB; `text: null` or empty clears it. New boxes you own get it at create; a box you own now gets it with `POST /boxes/{id}/instructions/apply`.',
        successDescription: 'Your instructions now',
      })
      .errors(apiErrors('invalid_request', 'unauthorized', 'not_found'))
      .input(
        asReturned(
          z.object(
            { text: z.string().nullable() },
            { error: 'body must be {text: string | null}' },
          ),
        ),
      )
      .output(asReturned(boxInstructionsSchema)),

    gitAccess: hubContract
      .route({
        method: 'GET',
        path: '/settings/git-access',
        tags: ACCOUNTS,
        summary: 'How this hub reaches GitHub',
        description:
          "`local`: the hub runs on the user's PC; boxes hold no git credential and the relay runs `git push` / `gh` on this machine with the user's own login, after approval (`login` is that machine's `gh` login, when it has one). `gh`: a control box with `hub.gitAuth=gh`, holding the GitHub token `hub setup` copied from the PC; `login` is the account it resolves to, `tokenRejected` means GitHub answered 401. `app`: a control box holding a GitHub App key, leasing 1-hour single-repo tokens to boxes; `app` names it and where it is installed (or `error` says its key is missing). The mode follows `hub.gitAuth` exactly. On a `gh` hub, `app` (id only) is present when an App is configured too, because the create worker clones through it. Lookups are cached for minutes and best-effort (`error` says why a detail is missing). The token is never returned.",
        successDescription: 'The git access in force',
      })
      .errors(apiErrors('unauthorized', 'backend_unavailable'))
      .output(asReturned(gitAccessSchema)),

    gitAccounts: hubContract
      .route({
        method: 'GET',
        path: '/settings/git-accounts',
        tags: ACCOUNTS,
        summary: 'Per-owner GitHub accounts on this hub',
        description:
          'A control box in `hub.gitAuth=gh` mode can hold a GitHub account per repo owner on top of its default token: every repo of an owner an account lists uses that account for clone, fetch, push, LFS and `gh`; anything else the default. `available` is false elsewhere (a local hub, app mode), with `reason`. The token is never returned.',
        successDescription: 'The accounts',
      })
      .errors(apiErrors('unauthorized', 'backend_unavailable'))
      .output(
        asReturned(
          z.object({
            available: z.boolean(),
            reason: z.string().optional(),
            accounts: z.array(gitAccountSchema),
          }),
        ),
      ),

    addGitAccount: hubContract
      .route({
        method: 'POST',
        path: '/settings/git-accounts',
        successStatus: 201,
        tags: ACCOUNTS,
        summary: 'Add a GitHub account for some repo owners (or replace its token)',
        description:
          'Checks the token with GitHub first (the login, the classic scopes, read access to the repos of these owners the hub knows from box registrations and workspaces). A token GitHub refuses is a 400; a repo it cannot read is a warning. An owner another login of the same host already holds is a 409 unless `replace` moves it. Adding a login that is already stored replaces its token and adds the owners.',
        successDescription: 'Stored',
      })
      .errors(apiErrors('invalid_request', 'unauthorized', 'conflict', 'backend_unavailable'))
      .input(
        asReturned(
          z.object({
            host: hostField,
            owners: ownersSchema.describe(
              'Required, except with `source: hub-default`, where the hub adds the owners the token serves.',
            ),
            token: z.string().describe('A classic or fine-grained token. Write-only.'),
            source: z
              .enum(['token', 'gh-user', 'hub-default'])
              .optional()
              .describe(
                "`hub-default`: the hub's own default token (`hub setup`). The hub adds the token's login, its organizations and the owners of known repos it can push to, and skips every owner another account holds instead of refusing.",
              ),
            replace: z.boolean().optional(),
          }),
        ),
      )
      .output(asReturned(gitAccountAddResultSchema)),

    checkGitAccount: hubContract
      .route({
        method: 'POST',
        path: '/settings/git-accounts/check',
        tags: ACCOUNTS,
        summary: 'Check a GitHub token without storing it',
        successDescription: 'What GitHub said',
      })
      .errors(apiErrors('invalid_request', 'unauthorized', 'conflict', 'backend_unavailable'))
      .input(
        asReturned(
          z.object({ host: hostField, token: z.string(), owners: ownersSchema.optional() }),
        ),
      )
      .output(asReturned(gitAccountCheckSchema)),

    removeGitAccount: hubContract
      .route({
        method: 'DELETE',
        path: '/settings/git-accounts/{host}/{login}',
        inputStructure: 'detailed',
        tags: ACCOUNTS,
        summary: 'Remove a GitHub account, or one of its owners',
        successDescription: 'Removed',
      })
      .errors(apiErrors('unauthorized', 'not_found', 'conflict', 'backend_unavailable'))
      .input(
        asReturned(
          z.object({
            params: z.object({ host: z.string(), login: z.string() }),
            query: z.object({
              owner: z
                .string()
                .optional()
                .describe('Remove only this owner; the account goes with its last owner.'),
            }),
          }),
        ),
      )
      .output(
        asReturned(
          z.object({
            host: z.string(),
            login: z.string(),
            owners: z.array(z.string()),
            accountRemoved: z.boolean(),
          }),
        ),
      ),

    startGitAccountLogin: hubContract
      .route({
        method: 'POST',
        path: '/settings/git-accounts/login',
        tags: ACCOUNTS,
        summary: 'Start a GitHub device sign-in on the hub for some repo owners',
        description:
          'Runs `gh auth login --web` on the hub in a throwaway config folder and answers once gh shows the one-time code (`state: waiting`, `userCode`, `url`; open the URL anywhere and enter the code), or still `starting`: poll `GET …/login/{session}`. On approval the hub checks and stores the token like `POST /settings/git-accounts` (`state: done`, `result`). The code expires after 15 minutes. One sign-in per host and owner set; at most 4 in flight.',
        successDescription: 'The sign-in',
      })
      .errors(apiErrors('invalid_request', 'unauthorized', 'conflict', 'backend_unavailable'))
      .input(
        asReturned(
          z.object({ host: hostField, owners: ownersSchema, replace: z.boolean().optional() }),
        ),
      )
      .output(asReturned(gitAccountLoginSchema)),

    gitAccountLogin: hubContract
      .route({
        method: 'GET',
        path: '/settings/git-accounts/login/{session}',
        tags: ACCOUNTS,
        summary: 'Poll a GitHub device sign-in',
        successDescription: 'The sign-in',
      })
      .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
      .input(z.object({ session: z.string() }))
      .output(asReturned(gitAccountLoginSchema)),

    cancelGitAccountLogin: hubContract
      .route({
        method: 'DELETE',
        path: '/settings/git-accounts/login/{session}',
        tags: ACCOUNTS,
        summary: 'Cancel a GitHub device sign-in',
        successDescription: 'The sign-in, cancelled',
      })
      .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
      .input(z.object({ session: z.string() }))
      .output(asReturned(gitAccountLoginSchema)),
  },
};
