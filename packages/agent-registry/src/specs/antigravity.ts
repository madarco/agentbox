/**
 * Antigravity CLI's registry row (Google's `agy`, the successor of Gemini CLI).
 *
 * Imports only the two dependency-free leaves (`@agentbox/core` for the
 * contract, `@agentbox/config` for the host state dir), for the same reason as
 * every other row: the registry sits below `sandbox-core`.
 *
 * Measured facts this row rests on are in
 * `docs/plans/antigravity-agent-plan.md`, Phase 0 (agy 1.5.32).
 */

import { join } from 'node:path';
import { STATE_DIR } from '@agentbox/config';
import { BOX_HOME, agentDirPrelude } from '@agentbox/core';
import type { AgentSyncSpec } from '@agentbox/core';

/** The volume root: everything agy keeps is under `~/.gemini`. */
const GEMINI_BOX_DIR = `${BOX_HOME}/.gemini`;
const AGY_CLI_REL = 'antigravity-cli';
const TOKEN_FILE = 'antigravity-oauth-token-unified';
const MANIFEST_BASE =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';

/**
 * Box-only settings, passed as `--settings` (merged over the user's synced
 * `settings.json` key by key, never written back — measured). Trusting
 * `/workspace` removes the "Do you trust this project?" prompt nothing on the
 * host could answer.
 */
export const ANTIGRAVITY_BOX_SETTINGS = JSON.stringify({
  trustedWorkspaces: ['/workspace'],
  showFeedbackSurvey: false,
});

/**
 * Download the latest build for this box's arch from Google's manifest, check
 * its sha512, install the tarball's single `antigravity` member as `agy`.
 *
 * The manifest keys are `linux_arm64` / `linux_amd64` (underscore). There is no
 * version pin: the manifest serves only the newest build and its download URL
 * carries a build id that cannot be derived from a version number.
 */
export function buildAgyInstall(): string {
  return [
    'set -e',
    'case "$(uname -m)" in x86_64|amd64) a=amd64;; aarch64|arm64) a=arm64;; *) echo "agentbox: agy has no build for $(uname -m)" >&2; exit 64;; esac',
    't=$(mktemp -d)',
    `curl -fsSL "${MANIFEST_BASE}/linux_$a.json" -o "$t/m.json"`,
    `u=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).url' "$t/m.json")`,
    `h=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).sha512' "$t/m.json")`,
    'curl -fsSL "$u" -o "$t/agy.tgz"',
    'echo "$h  $t/agy.tgz" | sha512sum -c - >/dev/null',
    'tar -xzf "$t/agy.tgz" -C "$t" antigravity',
    'install -m 0755 "$t/antigravity" /usr/local/bin/agy',
    'rm -rf "$t"',
  ].join('; ');
}

export const antigravitySpec: AgentSyncSpec = {
  id: 'antigravity',
  aliases: ['agy'],
  sessionName: 'antigravity',
  binary: 'agy',
  seedPromptFlag: '-i',
  install: {
    recipe: { kind: 'exec', script: buildAgyInstall() },
    runAs: 'root',
    postInstall: [
      // No credentials-volume dir and no symlink into it: agy saves its token by
      // temp file + rename, which replaces a symlink with a real file (measured),
      // so the token stays a plain file under ~/.gemini on every provider.
      ...agentDirPrelude([GEMINI_BOX_DIR, `${GEMINI_BOX_DIR}/${AGY_CLI_REL}`]),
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
      // The token and its marker by name: relative to this source root, the
      // credential's `boxRelPath` would not match. On macOS they never exist
      // (Keychain); a Linux host's login reaches cloud boxes via the backup.
      exclude: [
        TOKEN_FILE,
        `${TOKEN_FILE}-session`,
        'brain',
        'conversations',
        'conversation_summaries.db',
        'log',
        'cli.log',
        'updater',
        'presence',
        'crashes',
        'daemon',
        // Holds onboarding.json: the box shows Google's first-run screens itself.
        'cache',
        'builtin',
        'implicit',
        'history.jsonl',
        'installation_id',
        'jetski_state.pbtxt',
        'last_check.timestamp',
      ],
    },
    {
      hostHomeRel: ['.gemini', 'config'],
      boxDir: GEMINI_BOX_DIR,
      relocToSubpath: 'config',
      // Per-machine project ids, created on first run.
      exclude: ['projects'],
    },
  ],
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
    identity: { jsonPaths: [['id_token_email']] },
    // `agy login --status` reports signed-out without this empty marker beside
    // the token (measured).
    companions: [`${TOKEN_FILE}-session`],
  },
  // No `accountKinds` in v1 (named logins come later). No `modelAuth`, ever:
  // Antigravity's terms forbid using its OAuth token outside the official
  // runtime, so this login is never a source for another agent.
  forwardedEnvKeys: ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL'],
  boxRunEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  launchFlags: ['--settings', ANTIGRAVITY_BOX_SETTINGS],
  caps: {
    resume: true,
    teleport: 'stub',
    teleportStubReason:
      'Antigravity sessions cannot be moved from this machine into a box yet; start a new one in the box.',
    activitySource: [],
  },
  pull: {
    items: [
      { group: AGY_CLI_REL, names: ['settings.json'] },
      { group: 'config', names: ['hooks.json', 'mcp_config.json', 'AGENTS.md'] },
    ],
  },
};
