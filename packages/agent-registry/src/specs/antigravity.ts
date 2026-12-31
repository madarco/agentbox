/**
 * Antigravity CLI's registry row (Google's `agy`, the successor of Gemini CLI).
 *
 * Imports only the two dependency-free leaves (`@agentbox/core` for the
 * contract, `@agentbox/config` for the host state dir), for the same reason as
 * every other row: the registry sits below `sandbox-core`.
 *
 * Measured facts this row rests on are in
 * `docs/plans/antigravity-agent-plan.md`, Phase 0 (agy 1.5.32, rechecked on 1.6.0).
 */

import { join } from 'node:path';
import { STATE_DIR } from '@agentbox/config';
import { BOX_HOME, BOX_INSTRUCTIONS_ANTIGRAVITY_FILE, agentDirPrelude } from '@agentbox/core';
import type { AgentSyncSpec } from '@agentbox/core';

/** The volume root: everything agy keeps is under `~/.gemini`. */
const GEMINI_BOX_DIR = `${BOX_HOME}/.gemini`;
const AGY_CLI_REL = 'antigravity-cli';
const TOKEN_FILE = 'antigravity-oauth-token-unified';
const MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';

/** Baked into every base: the `title` command that reports agy's activity. */
const AGY_STATE_SCRIPT_BAKED = '/usr/local/share/agentbox/antigravity-agentbox-state.cjs';
/** Where the seed puts it, relative to the volume root (`~/.gemini`). */
const AGY_STATE_SCRIPT_REL = `${AGY_CLI_REL}/agentbox-state.cjs`;

/**
 * Box-only settings, passed as `--settings` (merged over the user's synced
 * `settings.json` key by key, never written back — measured). Trusting
 * `/workspace` removes the "Do you trust this project?" prompt nothing on the
 * host could answer. The `title` command is agy's only report of "waiting for
 * approval", so it is the activity source (it replaces a `title` command the
 * user set, in the box only).
 */
export const ANTIGRAVITY_BOX_SETTINGS = JSON.stringify({
  trustedWorkspaces: ['/workspace'],
  showFeedbackSurvey: false,
  title: { command: `node ${GEMINI_BOX_DIR}/${AGY_STATE_SCRIPT_REL}` },
});

/** Where the install records the agy version it put on the box. */
export const AGY_VERSION_FILE = '/usr/local/share/agentbox/agy-version';

/**
 * Download agy for this box's arch from Google's manifest, check its sha512,
 * install the tarball's single `antigravity` member as `agy`, and record the
 * version in {@link AGY_VERSION_FILE}.
 *
 * The manifest keys are `linux_arm64` / `linux_amd64` (underscore). It serves
 * only the newest build (no per-version manifest; its download URL carries a
 * build id), so `antigravity.version` cannot fetch an older one: a pin that
 * differs from what the manifest serves fails the install, naming both, rather
 * than installing something else. The sha512 comes from the same manifest, so
 * it catches a corrupt download, not a tampered manifest.
 */
export function buildAgyInstall(): string {
  return [
    'set -e',
    'v="${AGENTBOX_AGENT_SETTING_VERSION:-latest}"',
    'case "$v" in latest) ;; *[!0-9A-Za-z.+-]*|"") echo "agentbox: antigravity.version must be latest or an exact version such as 1.5.32 (got: $v)" >&2; exit 64;; esac',
    'case "$(uname -m)" in x86_64|amd64) a=amd64;; aarch64|arm64) a=arm64;; *) echo "agentbox: agy has no build for $(uname -m)" >&2; exit 64;; esac',
    't=$(mktemp -d)',
    // A failed download or check must not leave ~470 MB behind.
    `trap 'rm -rf "$t"' EXIT`,
    `curl -fsSL "${MANIFEST_BASE}/linux_$a.json" -o "$t/m.json"`,
    `j() { node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).$1" "$t/m.json"; }`,
    'u=$(j url); h=$(j sha512); mv=$(j version)',
    'if [ "$v" != latest ] && [ "$v" != "$mv" ]; then echo "agentbox: antigravity.version is $v, but Google only serves agy $mv; set antigravity.version to $mv or latest" >&2; exit 64; fi',
    'curl -fsSL "$u" -o "$t/agy.tgz"',
    'echo "$h  $t/agy.tgz" | sha512sum -c - >/dev/null',
    'tar -xzf "$t/agy.tgz" -C "$t" antigravity',
    'install -m 0755 "$t/antigravity" /usr/local/bin/agy',
    `mkdir -p "$(dirname ${AGY_VERSION_FILE})" && printf "%s\\n" "$mv" > ${AGY_VERSION_FILE}`,
  ].join('; ');
}

/**
 * What of `~/.gemini/antigravity-cli/` a box gets from the host: user config
 * only. `skills/***` keeps a skills dir with its contents. Never an
 * `mcp_config.json`: MCP servers carry keys, and a box's come from the hub
 * library (agy reads them from `config/`, whose copy the stager strips).
 */
/**
 * What the Antigravity app (the desktop IDE, connected to a box over SSH)
 * installs in the box, its own Google login included: never synced, staged,
 * backed up or pulled. Outside both synced dirs anyway; named in their
 * excludes so that stays true if a release moves one of them inside.
 */
export const AGY_APP_PATHS: readonly string[] = [
  'jetski-standalone-oauth-token-unified*',
  // Anchored to the synced dir's root: unanchored, rsync would also drop a
  // user's own `skills/antigravity/`.
  '/antigravity/',
];

export const AGY_CLI_ALLOWLIST: readonly string[] = [
  'settings.json',
  'keybindings.json',
  'hooks.json',
  'AGENTS.md',
  'skills/',
  'skills/***',
];

/** The takeover link `agy --remote-control` prints, as a regex source. */
export const ANTIGRAVITY_TAKEOVER_URL = 'https://antigravity\\.google\\.com/r/[A-Za-z0-9-]+';

export const antigravitySpec: AgentSyncSpec = {
  id: 'antigravity',
  aliases: ['agy'],
  sessionName: 'antigravity',
  binary: 'agy',
  // The pane title is the `title` command's output: the conversation's
  // generated title, or this placeholder before the first prompt.
  paneTitle: { placeholders: ['Antigravity'] },
  // What `agy --remote-control` prints (measured, 1.6.0): `.../r/<uuid>-v2`.
  remoteControlUrl: ANTIGRAVITY_TAKEOVER_URL,
  // The line it prints the link on (measured, 1.6.0, `--remote-control` and the
  // `/remote-control` command alike).
  remoteControlLine: `Open (${ANTIGRAVITY_TAKEOVER_URL}) on another device to take over`,
  seedPromptFlag: '-i',
  install: {
    recipe: { kind: 'exec', script: buildAgyInstall() },
    runAs: 'root',
    postInstall: [
      // No credentials-volume dir and no symlink into it: agy saves its token by
      // temp file + rename, which replaces a symlink with a real file (measured),
      // so the token stays a plain file under ~/.gemini on every provider.
      ...agentDirPrelude([GEMINI_BOX_DIR, `${GEMINI_BOX_DIR}/${AGY_CLI_REL}`]),
      // The target of the box-instructions include another box may have written
      // into the shared `~/.gemini/AGENTS.md`: empty until this box's owner has
      // text. A missing one leaves the raw include line in agy's prompt (measured).
      `mkdir -p "$(dirname ${BOX_INSTRUCTIONS_ANTIGRAVITY_FILE})"`,
      `{ [ -e ${BOX_INSTRUCTIONS_ANTIGRAVITY_FILE} ] || install -m 0644 /dev/null ${BOX_INSTRUCTIONS_ANTIGRAVITY_FILE}; }`,
    ].join(' && '),
  },
  dockerVolume: 'agentbox-antigravity-config',
  // An allowlist of the two dirs agy owns, not all of `~/.gemini`: the old
  // Gemini CLI keeps its own OAuth token (`oauth_creds.json`) in the same dir,
  // and a denylist would ship any credential file it adds later.
  staticPaths: [
    {
      hostHomeRel: ['.gemini', AGY_CLI_REL],
      boxDir: GEMINI_BOX_DIR,
      relocToSubpath: AGY_CLI_REL,
      // An allowlist: this dir is mostly agy's own state (conversation
      // summaries in `jetbox_*`, `jetski_state.pbtxt`, `brain/`, `history.jsonl`,
      // caches, logs), and a new release adds more. Only the user's own config
      // goes into a box (and into a shared cloud snapshot). rsync filter rules
      // are first-match-wins: the includes, then everything else out.
      include: AGY_CLI_ALLOWLIST.map((name) => `/${name}`),
      // The token glob is covered by `*`; named so the row states the login
      // (and a refresh's leftover temp copy) never travels this way.
      exclude: [`${TOKEN_FILE}*`, ...AGY_APP_PATHS, '*'],
    },
    {
      hostHomeRel: ['.gemini', 'config'],
      boxDir: GEMINI_BOX_DIR,
      relocToSubpath: 'config',
      // Per-machine project ids, created on first run.
      exclude: ['projects', ...AGY_APP_PATHS],
    },
  ],
  // Session history (docs/agent-history-plan.md): one append-only JSONL per
  // conversation, in a dir named after its id. `transcript_full.jsonl` beside
  // it is the same steps with more detail; the short one is enough.
  history: {
    transcripts: [
      {
        root: `${AGY_CLI_REL}/brain`,
        format: 'jsonl',
        mode: 'append',
        sessionFiles: [
          '<sessionId>/.system_generated/logs/transcript.jsonl',
          // agy's generated titles, written by the `title` command (not agy):
          // the transcript never carries them.
          '<sessionId>/.system_generated/agentbox-title.jsonl',
        ],
      },
    ],
  },
  credential: {
    boxRelPath: `${AGY_CLI_REL}/${TOKEN_FILE}`,
    boxAbsPath: `${GEMINI_BOX_DIR}/${AGY_CLI_REL}/${TOKEN_FILE}`,
    hostBackup: join(STATE_DIR, 'antigravity-credentials.json'),
    // The config root itself, not a `~/.agentbox-creds` dir behind a symlink
    // (a refresh would replace the symlink): the cloud seed extracts the staged
    // `antigravity-cli/<token>` straight to where agy reads it.
    cloudMountPath: GEMINI_BOX_DIR,
    cloudSubpath: 'antigravity/',
    realShape: 'nonempty-json',
    // No `freshness`: a refresh keeps the same refresh token (measured), so
    // last-writer-wins is safe; `expiry` is an RFC 3339 string anyway.
    // NOT bind-mountable: the rename onto a bind-mounted file fails and agy has
    // no in-place fallback (measured), so a docker box uses the volume's file.
    bindMountable: false,
    // Antigravity's terms allow its OAuth token only in the official runtime,
    // so it is never a `modelAuth` source for another agent (enforced).
    borrowable: false,
    identity: { jsonPaths: [['id_token_email']] },
    // `agy login --status` reports signed-out without this empty marker beside
    // the token (measured).
    companions: [`${TOKEN_FILE}-session`],
  },
  // Named LLM accounts (docs/llm-accounts-plan.md): Google logins only, each in
  // its own config volume. `agy login` needs a person at a terminal (a pasted
  // code, then the first-run screens), so the hub cannot run it. The login is
  // still never a `modelAuth` source (`borrowable: false`) and never proxied
  // (no `llmHosts`).
  accountKinds: ['login'],
  accountLoginFromTerminal: true,
  // A box on a named Google login never runs on the host's API key instead.
  accountSuppressEnv: ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL'],
  forwardedEnvKeys: ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL'],
  boxRunEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  launchFlags: ['--settings', ANTIGRAVITY_BOX_SETTINGS],
  // Written by agy when the user finishes Google's first-run screens (color
  // theme, Terms of Service). AgentBox never writes it; it reaches a box only
  // as the user's own copy (the docker volume, or the backup cloud boxes get).
  unattendedStartRequires: {
    path: `${GEMINI_BOX_DIR}/${AGY_CLI_REL}/cache/onboarding.json`,
    message:
      "Antigravity in {box} is waiting on Google's first-run screens (terms included), which only you can answer. Attach and finish them (`agentbox antigravity attach {box}`), then re-run.",
  },
  caps: {
    resume: true,
    teleport: 'stub',
    teleportStubReason:
      'Antigravity sessions cannot be moved from this machine into a box yet; start a new one in the box.',
    // The seeded `title` command (`seeds` below).
    activitySource: ['plugin'],
  },
  seeds: [
    {
      bakedPath: AGY_STATE_SCRIPT_BAKED,
      destRel: AGY_STATE_SCRIPT_REL,
      sharedAsset: 'antigravity-agentbox-state.cjs',
      label: 'the agentbox-state title command',
    },
  ],
  // The hub's skills library (docs/hub-skills-plan.md). agy 1.6.0 loads skills
  // from `~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills` and
  // `~/.agents/skills`, symlinked skill dirs included, and from every dir a
  // `~/.gemini/config/skills.json` `entries` item names; a missing one is
  // skipped silently (all measured). On docker both `~/.gemini` and `~/.agents`
  // are volumes every box shares, so ctl names the box-local library dir in
  // `skills.json` (the same entry in every box) instead of linking into one.
  skills: {
    dirs: ['.gemini/config/skills', '.gemini/antigravity-cli/skills', '.agents/skills'],
    inject: {
      kind: 'manifest',
      file: '~/.gemini/config/skills.json',
      arrayPath: ['entries'],
      entry: { path: '{dir}' },
    },
  },
  // AgentBox MCP server and the box's library servers, written by ctl. agy reads
  // `mcpServers` from this file and takes ctl's `{type: 'stdio', command, args}`
  // entry as is (measured, 1.6.0). The host's own servers never reach a box: the
  // stager drops them (`stripAntigravityMcpInDir`).
  mcp: {
    file: '~/.gemini/config/mcp_config.json',
    format: 'json',
    serversPath: ['mcpServers'],
    entry: 'stdio',
  },
  settings: [
    {
      key: 'version',
      type: 'string',
      default: 'latest',
      description:
        'Which agy release a box gets: `latest`, or an exact version such as `1.6.0`. Google serves only its newest build, so a pin cannot install an older one: it fails the install, naming the version Google serves, instead of drifting. Bake-time - changing it re-derives the agent layer.',
      affectsBake: true,
    },
    {
      key: 'remoteControl',
      type: 'bool',
      default: false,
      description:
        "Launch agy with `--remote-control`, so the box's session can be taken over from antigravity.google.com (signed in as the box's Google account). `agentbox ls` and the hub show the takeover URL while the session runs. `--remote-control` on `agentbox antigravity` turns it on for that box, restarts included. Rides the launch, so it takes effect on the agent's next start.",
    },
    {
      key: 'account',
      type: 'string',
      default: 'default',
      description:
        "Named LLM account new boxes of this agent run on (`agentbox credentials` lists them, `agentbox credentials use` sets it; `default` is the plain login). Read from your global or per-project config only - a repo's agentbox.yaml cannot choose it. Recorded on the box at create; `--account` overrides it.",
    },
  ],
  pull: {
    items: [
      { group: AGY_CLI_REL, names: ['settings.json'] },
      // Not `mcp_config.json`: a box's is AgentBox's own (the `agentbox` and
      // `servers` entries), which on the host would replace the user's servers.
      { group: 'config', names: ['hooks.json', 'AGENTS.md'] },
    ],
  },
};
