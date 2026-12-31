import type { AgentVolumeChoice } from './agents/module.js';
import { chmod, mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { execa } from 'execa';
import { localDockerRun, type DockerRun } from '../docker-run.js';
import { STATE_DIR } from '../state.js';

// The pure, agent-neutral credential guards moved to the credentials concern in
// @agentbox/sandbox-core (the per-agent real-credential shape is registry data,
// `credential.realShape`, shared with cloud). Re-exported here so existing
// docker importers/tests — and the `@agentbox/sandbox-docker` barrel — are
// untouched.
//
// The two claude-OAUTH guards that used to ride along here
// (`hostClaudeAccessTokenExpired` / `hostClaudeLoginDead`) went further: they
// only mean anything for a `claude-oauth` blob, so they live in
// `@agentbox/agent-claude` now.
export {
  isRealAgentCredential,
  hostBackupHasCredentials,
  type CredentialAgentKind,
} from '@agentbox/sandbox-core';
import { resolveAgentSpec } from '@agentbox/sandbox-core';
import { requireAgentCredential } from '@agentbox/core';

/**
 * Host-side backup of the in-box Claude Code OAuth credentials.
 *
 * Claude's interactive login (inside a box) writes the only Linux auth file:
 * `~/.claude/.credentials.json`, holding a `claudeAiOauth` block with a real
 * `refreshToken` — that refresh token is what makes claude report "Claude Max"
 * instead of "Claude API". This host backup mirrors that blob so a fresh
 * `--isolate-claude-config` box, or a recreated shared volume, can be seeded
 * with the user's login instead of forcing a re-login.
 *
 * Security: the file holds a live refresh token. It is written mode 0600 under
 * `~/.agentbox/` (already the 0600-convention dir for `auth.json`). Plaintext
 * on disk matches the existing model — the claude-config volume already stores
 * the same blob in the clear; macOS Keychain is the *host* claude's store and
 * is unreachable from a Linux container.
 */
export const CREDENTIALS_BACKUP_FILE = join(STATE_DIR, 'claude-credentials.json');

/**
 * Host-side backups of the in-box codex / opencode auth files, the cloud
 * analogue of {@link CREDENTIALS_BACKUP_FILE} for Claude. Unlike docker (which
 * bind-mounts the host's real `~/.codex` / `~/.config/opencode`), cloud
 * providers have no shared volume, so a login captured inside a cloud box is
 * stored here (by `extractCloudAgentCredentials` on `checkpoint --set-default`)
 * and re-pushed to the next box. The cloud stagers prefer these copies and fall
 * back to the host's real path when absent. Written mode 0600 like the claude
 * backup.
 */
export const CODEX_CREDENTIALS_BACKUP_FILE = join(STATE_DIR, 'codex-credentials.json');
export const OPENCODE_CREDENTIALS_BACKUP_FILE = join(STATE_DIR, 'opencode-credentials.json');

/** Result line parser for the volume→backup extract helper. Pure (unit-tested). */
export function parseExtractResult(stdout: string): { copied: boolean } {
  return { copied: /\bCOPIED=yes\b/.test(stdout) };
}

/**
 * One-directional extract of a codex/opencode `auth.json` from a shared docker
 * config volume to a host backup under `~/.agentbox` — the cloud analogue of
 * `syncClaudeCredentials`'s extract, used after a host `agentbox <agent> login`
 * so the cloud push can seed the captured login into future boxes. The volume
 * root holds `auth.json` (same convention `volumeHas{Codex,Opencode}Auth` uses
 * for `/dst/auth.json`). Best-effort: any failure resolves to not-copied and
 * never throws into a login flow.
 */
export async function extractVolumeAuthToBackup(opts: {
  volume: string;
  image: string;
  backupFile: string;
  /** The credential's path inside the volume. Defaults to `auth.json`. */
  relPath?: string;
}): Promise<{ copied: boolean }> {
  try {
    await mkdir(STATE_DIR, { recursive: true });
    const script =
      'COPIED=no; ' +
      'if [ -s "/dst/$SRC" ]; then cp -a "/dst/$SRC" "/host-state/$DEST" && COPIED=yes; fi; ' +
      'echo "COPIED=$COPIED"';
    const { stdout } = await execa('docker', [
      'run',
      '--rm',
      '--user',
      '0',
      '-v',
      `${opts.volume}:/dst`,
      '-v',
      `${STATE_DIR}:/host-state`,
      '-e',
      // Pass the destination filename via env so the path isn't interpolated
      // into the script string (keeps the docker arg list static + injection-safe).
      `DEST=${basename(opts.backupFile)}`,
      '-e',
      `SRC=${opts.relPath ?? 'auth.json'}`,
      opts.image,
      'sh',
      '-c',
      script,
    ]);
    const result = parseExtractResult(stdout);
    if (result.copied) await chmod(opts.backupFile, 0o600).catch(() => {});
    return result;
  } catch {
    return { copied: false };
  }
}

/** Extract codex `auth.json` from its shared volume to `~/.agentbox/codex-credentials.json`. */
export function extractCodexCredentials(
  volume: string,
  image: string,
): Promise<{ copied: boolean }> {
  return extractVolumeAuthToBackup({ volume, image, backupFile: CODEX_CREDENTIALS_BACKUP_FILE });
}

/** Extract opencode `auth.json` from its shared volume to `~/.agentbox/opencode-credentials.json`. */
export function extractOpencodeCredentials(
  volume: string,
  image: string,
): Promise<{ copied: boolean }> {
  return extractVolumeAuthToBackup({ volume, image, backupFile: OPENCODE_CREDENTIALS_BACKUP_FILE });
}

export type CredentialSyncDirection = 'extracted' | 'seeded' | 'noop';

export interface SyncClaudeCredentialsResult {
  /**
   * `extracted` — the volume's live credentials were copied out to the host
   * backup. `seeded` — the host backup was copied into an empty volume.
   * `noop` — nothing to do (or the best-effort helper failed silently).
   */
  direction: CredentialSyncDirection;
  /**
   * Whether the volume holds a real OAuth blob *after* the sync (true also
   * right after a `seeded`). When false, the in-box claude will fall back to
   * the setup-token / API key, or prompt for an interactive login.
   */
  volumeHasCredentials: boolean;
}

export interface VolumeClaudeCredentials {
  /** A `.credentials.json` exists in the shared claude-config volume. */
  present: boolean;
  /** That file carries a usable (non-empty) `claudeAiOauth.refreshToken`. */
  hasRefreshToken: boolean;
}

/**
 * Parse the `PRESENT=<yes|no> REFRESH=<yes|no>` line the probe container prints.
 * Pure — unit-tested independently of docker.
 */
export function parseVolumeClaudeCredentials(stdout: string): VolumeClaudeCredentials {
  return {
    present: /\bPRESENT=yes\b/.test(stdout),
    hasRefreshToken: /\bREFRESH=yes\b/.test(stdout),
  };
}

// Probe the live `.credentials.json` the box actually boots from. `jq` ships in
// the box image; the "usable" test matches SYNC_SCRIPT — a non-empty
// `claudeAiOauth.refreshToken`. A file present with a blanked refreshToken is
// the dead state claude leaves behind after a rejected refresh.
const VOLUME_CRED_PROBE_SCRIPT = `
PRESENT=no
REFRESH=no
VOL=/dst/.credentials.json
if [ -f "$VOL" ]; then
  PRESENT=yes
  if jq -e '(.claudeAiOauth.refreshToken // "") | length > 0' "$VOL" >/dev/null 2>&1; then REFRESH=yes; fi
fi
echo "PRESENT=$PRESENT REFRESH=$REFRESH"
`;

/**
 * Inspect the shared claude-config VOLUME's live `.credentials.json` — the
 * authoritative store the in-box claude reads and refreshes. Unlike the host
 * backup (a mirror that lags and diverges when a refresh fails), this reports
 * what the next box will actually boot with: whether a credentials file exists
 * and whether it still holds a usable refresh token. Used to offer a re-login
 * only when the volume's login is dead (file present, refresh token blanked),
 * not on a merely-stale access token the in-box refresh can renew on its own.
 *
 * Best-effort: an unreadable volume / missing image resolves to
 * `{ present: false, hasRefreshToken: false }` and never throws into a flow.
 */
export async function volumeClaudeCredentials(
  volume: string,
  image: string,
  run: DockerRun = localDockerRun,
): Promise<VolumeClaudeCredentials> {
  try {
    const res = await run([
      'run',
      '--rm',
      '--user',
      '0',
      '-v',
      `${volume}:/dst`,
      image,
      'sh',
      '-c',
      VOLUME_CRED_PROBE_SCRIPT,
    ]);
    if (res.exitCode !== 0) return { present: false, hasRefreshToken: false };
    return parseVolumeClaudeCredentials(res.stdout);
  } catch {
    return { present: false, hasRefreshToken: false };
  }
}

/**
 * Parse the `EXTRACTED=<yes|no> SEEDED=<yes|no> VOLREAL=<yes|no>` line the
 * helper container prints. Pure — unit-tested independently of docker.
 */
export function parseSyncResult(stdout: string): SyncClaudeCredentialsResult {
  const volumeHasCredentials = /\bVOLREAL=yes\b/.test(stdout);
  if (/\bEXTRACTED=yes\b/.test(stdout)) return { direction: 'extracted', volumeHasCredentials };
  if (/\bSEEDED=yes\b/.test(stdout)) return { direction: 'seeded', volumeHasCredentials };
  return { direction: 'noop', volumeHasCredentials };
}

// Bidirectional, best-effort, NEWEST-WINS. `jq` ships in the box image. A
// credentials blob only counts as "real" when `claudeAiOauth.refreshToken` is a
// non-empty string — a setup-token blob has an accessToken but no refreshToken,
// and seeding/extracting it would just reproduce the "Claude API" label. The
// final `echo` always runs so the caller can read the outcome; a failed `cp`
// leaves the flag at `no` and the whole thing still exits 0.
//
// The direction is decided by `claudeAiOauth.expiresAt`, which strictly
// increases on every OAuth refresh — the same ordering key the relay's
// `shouldAcceptCredentialUpdate` fan-out gate uses. This used to extract
// volume→host unconditionally whenever the volume held any refresh token, which
// let a stale volume overwrite a fresher backup. Since a refresh ROTATES the
// refresh token, the older blob isn't merely expired, it is dead — so a
// downgrade here logs the whole fleet out. It also never seeded a volume that
// already had *some* credential, so a volume left holding a rotated-dead blob
// could never be repaired from a good backup.
/**
 * The jq path for claude's declared freshness field, rendered from the SAME spec
 * entry `shouldAcceptCredentialUpdate` reads.
 *
 * This script is the rule's second implementation, in another language, running
 * in a container that has only `jq`. Hardcoding the field here is what made it a
 * copy that could drift; `credential-freshness.test.ts` pins the two together.
 */
const FRESHNESS_JQ = (
  requireAgentCredential(resolveAgentSpec('claude')).freshness?.jsonPath ?? [
    'claudeAiOauth',
    'expiresAt',
  ]
)
  .map((k: string) => `.${k}`)
  .join('');

export const SYNC_SCRIPT = `
EXTRACTED=no
SEEDED=no
VOL=/dst/.credentials.json
HOST="/host-state/\${HOST_REL:-claude-credentials.json}"
mkdir -p "$(dirname "$HOST")"
num() { case "$1" in ''|*[!0-9]*) echo 0;; *) echo "$1";; esac; }
if [ -f "$VOL" ] && jq -e '(.claudeAiOauth.refreshToken // "") | length > 0' "$VOL" >/dev/null 2>&1; then VOL_REAL=yes; else VOL_REAL=no; fi
if [ -f "$HOST" ] && jq -e '(.claudeAiOauth.refreshToken // "") | length > 0' "$HOST" >/dev/null 2>&1; then HOST_REAL=yes; else HOST_REAL=no; fi
VOL_EXP=$(num "$(jq -r '(${FRESHNESS_JQ} // 0) | floor' "$VOL" 2>/dev/null)")
HOST_EXP=$(num "$(jq -r '(${FRESHNESS_JQ} // 0) | floor' "$HOST" 2>/dev/null)")
if [ "$VOL_REAL" = yes ] && [ "$ISOLATE" != yes ] && { [ "$HOST_REAL" = no ] || [ "$VOL_EXP" -gt "$HOST_EXP" ]; }; then
  cp -a "$VOL" "$HOST" && chmod 600 "$HOST" && EXTRACTED=yes
elif [ "$HOST_REAL" = yes ] && { [ "$VOL_REAL" = no ] || [ "$HOST_EXP" -gt "$VOL_EXP" ]; }; then
  cp -a "$HOST" "$VOL" && chown 1000:1000 "$VOL" && chmod 600 "$VOL" && SEEDED=yes && VOL_REAL=yes
fi
echo "EXTRACTED=$EXTRACTED SEEDED=$SEEDED VOLREAL=$VOL_REAL"
`;

/**
 * Bidirectionally sync the box's `.credentials.json` with the host backup,
 * newest `claudeAiOauth.expiresAt` wins:
 *
 *  - volume blob is real, newer than the backup (or the backup isn't real), and
 *    the box is **not** isolate → copy it OUT to {@link CREDENTIALS_BACKUP_FILE}
 *    (the usual case: the volume is the live copy the in-box claude refreshes).
 *  - host backup is real and newer than the volume's (or the volume has no
 *    credentials at all) → copy it IN. Seeds a fresh isolate box or a recreated
 *    shared volume, and repairs a volume whose copy was rotated dead by another
 *    box while this one sat idle.
 *  - otherwise → noop.
 *
 * Isolate boxes are read-seed only — never extract — so N isolate boxes can't
 * race on the single host backup.
 *
 * Best-effort: any failure resolves to `{ direction: 'noop' }` and never
 * throws into a box operation.
 */
export async function syncClaudeCredentials(
  spec: AgentVolumeChoice,
  opts: {
    image: string;
    isolate: boolean;
    /**
     * The host-side file, relative to `~/.agentbox`. Absent = the legacy
     * `claude-credentials.json` (the default account). A NAMED account's
     * volume syncs against `credentials/claude/<id>.json` instead, so it can
     * never land in, or be seeded from, the default login.
     */
    hostBackupRel?: string;
  },
): Promise<SyncClaudeCredentialsResult> {
  if (opts.hostBackupRel !== undefined && !/^[A-Za-z0-9._/-]+$/.test(opts.hostBackupRel)) {
    return { direction: 'noop', volumeHasCredentials: false };
  }
  if (opts.hostBackupRel?.split('/').some((seg) => seg === '..' || seg === '')) {
    return { direction: 'noop', volumeHasCredentials: false };
  }
  try {
    await mkdir(STATE_DIR, { recursive: true });
    const { stdout } = await execa('docker', [
      'run',
      '--rm',
      '--user',
      '0',
      '-v',
      `${spec.volume}:/dst`,
      '-v',
      `${STATE_DIR}:/host-state`,
      '-e',
      `ISOLATE=${opts.isolate ? 'yes' : 'no'}`,
      ...(opts.hostBackupRel ? ['-e', `HOST_REL=${opts.hostBackupRel}`] : []),
      opts.image,
      'sh',
      '-c',
      SYNC_SCRIPT,
    ]);
    const result = parseSyncResult(stdout);
    // The helper runs as root; re-assert 0600 from the host side so the backup
    // is owner-only regardless of how the bind mount maps ownership.
    if (result.direction === 'extracted') {
      const written = opts.hostBackupRel
        ? join(STATE_DIR, opts.hostBackupRel)
        : CREDENTIALS_BACKUP_FILE;
      await chmod(written, 0o600).catch(() => {});
    }
    return result;
  } catch {
    return { direction: 'noop', volumeHasCredentials: false };
  }
}
