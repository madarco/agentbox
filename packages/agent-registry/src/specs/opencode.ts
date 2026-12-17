/**
 * OpenCode's registry row — the DATA half of this package.
 *
 * Imports only the two dependency-free leaves (`@agentbox/core` for the
 * contract, `@agentbox/config` for the host state dir) on purpose: this entry is read by
 * the agent registry, which `sandbox-core` depends on, which in turn everything
 * depends on. Anything heavier here is a dependency cycle. See this package's
 * `tsup.config.ts`.
 */

import { join } from 'node:path';
import { STATE_DIR } from '@agentbox/config';
import { BOX_USER, BOX_HOME, BOX_CREDS_DIR, agentDirPrelude } from '@agentbox/core';
import type { AgentSyncSpec } from '@agentbox/core';

import { buildCodexImportScript, codexImportMarker } from './_codex-import.js';

const OPENCODE_BOX_DIR = `${BOX_HOME}/.local/share/opencode`;
/** Baked alongside the setup guide: opencode's activity-reporting plugin. */
const OPENCODE_PLUGIN_PATH = '/usr/local/share/agentbox/opencode-agentbox-plugin.js';

export const opencodeSpec: AgentSyncSpec = {
  id: 'opencode',
  aliases: [],
  sessionName: 'opencode',
  // Measured on 1.19.6: `OC | <title, cut at about 40 chars>…`, and `OpenCode`
  // before a session has a title.
  paneTitle: {
    strip: ['^OC \\|\\s*'],
    placeholders: ['OpenCode', 'OC'],
  },
  binary: 'opencode',
  seedPromptFlag: '--prompt',
  install: {
    recipe: { kind: 'npm', package: 'opencode-ai' },
    runAs: 'root',
    postInstall: [
      ...agentDirPrelude([OPENCODE_BOX_DIR], 'opencode'),
      `ln -sfn ${BOX_CREDS_DIR}/opencode/auth.json ${OPENCODE_BOX_DIR}/auth.json`,
      `chown -R ${BOX_USER}:${BOX_USER} ${BOX_HOME}/.local`,
      `chown -h ${BOX_USER}:${BOX_USER} ${OPENCODE_BOX_DIR}/auth.json`,
    ].join(' && '),
  },
  dockerVolume: 'agentbox-opencode-config',
  // The three-XDG-dir layout as DATA: the generic seed loop reproduces
  // `ensureOpencodeVolume`'s three-source rsync (data + config→config +
  // state→.state/opencode newest-wins) with no tool-specific control flow.
  staticPaths: [
    {
      hostHomeRel: ['.local', 'share', 'opencode'],
      boxDir: OPENCODE_BOX_DIR,
      // Push excludes for the data tree (single source of truth; consumed by
      // `agentPushExcludes`, which also derives the credential file and the
      // live-database deny). The rest is host-only runtime state.
      exclude: [
        'storage',
        'log',
        'project',
        'cache',
        'bin',
        'repos',
        'snapshot',
        'config',
        // The history row cursor's per-session output (box-written).
        'agentbox-history',
      ],
    },
    { hostHomeRel: ['.config', 'opencode'], boxDir: OPENCODE_BOX_DIR, relocToSubpath: 'config' },
    {
      hostHomeRel: ['.local', 'state', 'opencode'],
      boxDir: OPENCODE_BOX_DIR,
      relocToSubpath: '.state/opencode',
      update: true,
      exclude: ['locks'],
      // Two-way, per-box state (the selected model). It ships via its own
      // newest-wins stager, never baked into a shared snapshot.
      stagedAs: 'state',
    },
  ],
  // Session history (docs/agent-history-plan.md). Sessions live in one live
  // sqlite db, so the box's row cursor copies each bound session's rows into
  // `agentbox-history/<sessionId>.jsonl` and that file is shipped. Message and
  // part rows are rewritten while a turn streams: they are copied once quiet.
  history: {
    transcripts: [
      {
        root: 'agentbox-history',
        format: 'sqlite',
        mode: 'snapshot',
        sessionFiles: ['<sessionId>.jsonl'],
        sqlite: {
          db: 'opencode.db',
          tables: [
            { name: 'session', id: 'id', session: 'id', updated: 'time_updated' },
            {
              name: 'message',
              id: 'id',
              session: 'session_id',
              updated: 'time_updated',
              settleMs: 20_000,
            },
            {
              name: 'part',
              id: 'id',
              session: 'session_id',
              updated: 'time_updated',
              parent: { column: 'message_id', table: 'message' },
              settleMs: 20_000,
            },
            // The todo list, for the live working-on line
            // (docs/agent-live-status-plan.md). Keyed (session_id, position):
            // the cursor reads rows per session, so `position` is the id.
            { name: 'todo', id: 'position', session: 'session_id', updated: 'time_updated' },
          ],
        },
      },
    ],
  },
  credential: {
    boxRelPath: 'auth.json',
    boxAbsPath: `${OPENCODE_BOX_DIR}/auth.json`,
    hostBackup: join(STATE_DIR, 'opencode-credentials.json'),
    cloudMountPath: '/home/vscode/.agentbox-creds/opencode',
    cloudSubpath: 'opencode/',
    realShape: 'nonempty-json',
    // Measured 2026-12-17: `opencode auth login` saves into a bind-mounted
    // auth.json in place (same inode, no error), so a docker box gets its own
    // file and can switch login.
    bindMountable: true,
  },
  // Named LLM accounts (docs/llm-accounts-plan.md): logins only. A named login's
  // volume starts without the host's credential file, so it holds only what was
  // signed in to it.
  accountKinds: ['login'],
  accountLoginFromTerminal: true,
  forwardedEnvKeys: [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'OPENROUTER_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_GENERATIVE_AI_API_KEY',
    'GOOGLE_API_KEY',
    'GROQ_API_KEY',
  ],
  boxRunEnv: {
    OPENCODE_CONFIG_DIR: `${OPENCODE_BOX_DIR}/config`,
    XDG_STATE_HOME: `${OPENCODE_BOX_DIR}/.state`,
  },
  // OpenCode auto-loads any JS/TS file under `$OPENCODE_CONFIG_DIR/plugins/`
  // at startup; this one subscribes to its event bus and shells
  // `agentbox-ctl opencode-state`. It is the ONLY source of opencode activity
  // (`activitySource: 'plugin'`), which is why its absence on the cloud
  // providers left every cloud opencode box reporting `unknown`.
  seeds: [
    {
      bakedPath: OPENCODE_PLUGIN_PATH,
      destRel: 'config/plugins/agentbox-state.js',
      sharedAsset: 'opencode-agentbox-plugin.js',
      label: 'the agentbox-state plugin',
    },
  ],
  // The hub's skills library: opencode scans `~/.opencode/skills` whatever
  // OPENCODE_CONFIG_DIR says, and nothing else uses that dir in a box (the config
  // volume is under ~/.local/share/opencode). Not OPENCODE_CONFIG_CONTENT
  // `skills.paths`: a config layer REPLACES the user's own `skills.paths` array
  // (measured, opencode 1.19.6), and it would need env delivery the VPS
  // providers' box.env drops.
  // AgentBox MCP server (docs/agent-history-plan.md, Phase 6). The global
  // config file is box-local (the host's config rides OPENCODE_CONFIG_DIR on the
  // volume), so writing it touches nothing the host synced.
  mcp: {
    file: '~/.config/opencode/opencode.json',
    format: 'json',
    serversPath: ['mcp'],
    entry: 'opencode',
  },
  skills: {
    dirs: ['.config/opencode/skills', '.claude/skills', '.agents/skills'],
    inject: { kind: 'dir', path: '/home/vscode/.opencode/skills' },
  },
  caps: {
    resume: false,
    teleport: 'stub',
    // OpenCode stores sessions in a multi-tenant SQLite DB with sibling
    // storage/, snapshot/ and repos/ dirs. A naive teleport would copy the
    // whole DB (leaking every other project's sessions into the sandbox), and
    // row-level extraction is real work: foreign keys, FTS indices, and
    // snapshot artifacts that live on disk outside the DB.
    teleportStubReason:
      'OpenCode session teleport is not yet supported in agentbox (sessions live in a multi-tenant SQLite DB at ~/.local/share/opencode/opencode.db; per-project extraction is tracked for a follow-up). Run `agentbox opencode` without -c / --resume to start a fresh session, or open an issue if you need this feature.',
    activitySource: ['plugin'],
  },
  // Box->host: two roots. `data` is staticPaths[0].boxDir; `config` is that
  // dir plus the config entry's relocToSubpath. The THIRD staticPaths entry
  // (~/.local/state/opencode, `update: true`) is deliberately absent: it is
  // newest-wins two-way state, and newest-wins is the opposite of pull's
  // additive never-overwrite rule.
  pull: {
    items: [
      { group: 'data', names: ['auth.json'] },
      {
        group: 'config',
        names: [
          'opencode.json',
          'opencode.jsonc',
          'agents',
          'commands',
          'modes',
          'plugins',
          'skills',
          'tools',
          'themes',
        ],
      },
    ],
  },
  // Multi-provider, so it can run on a Codex (ChatGPT) subscription the host
  // already holds. The import is a field mapping into its own store — see
  // `buildCodexImportScript` for what was measured to make that safe.
  modelAuth: {
    sources: [
      { kind: 'agent', agent: 'codex', label: 'Your Codex login (ChatGPT subscription OAuth)' },
    ],
    ingest: {
      kind: 'command',
      name: 'opencode-model-auth',
      command: buildCodexImportScript({
        agentId: 'opencode',
        storePath: `${OPENCODE_BOX_DIR}/auth.json`,
        providerKey: 'openai',
        marker: codexImportMarker('opencode'),
      }),
    },
  },
  settings: [
    {
      key: 'modelAuth',
      type: 'enum-list',
      enumValues: ['none', 'codex'],
      default: 'none',
      description:
        'Which host model-provider logins a new opencode box is seeded with, comma-separated. `codex` copies your Codex (ChatGPT) OAuth login into the box and imports it as `openai`. `none` leaves model auth to the box, and is only valid on its own. `--model-auth` overrides per create.',
    },
    {
      key: 'account',
      type: 'string',
      default: 'default',
      description:
        "Named LLM account new boxes of this agent run on (`agentbox credentials` lists them, `agentbox credentials use` sets it; `default` is the plain login). Read from your global or per-project config only - a repo's agentbox.yaml cannot choose it. Recorded on the box at create; `--account` overrides it.",
    },
  ],
};
