/**
 * Concern: credentials — the per-agent login secrets (`~/.claude/.credentials.json`
 * for claude, `auth.json` for codex/opencode) that ride separately from static
 * config because they change per login and must never be baked into a shared
 * snapshot.
 *
 * What lives here is the provider-neutral core of the concern:
 *  - the pure host-side guards (`isRealAgentCredential`,
 *    `hostBackupHasCredentials`) — the "is this blob real / expired?" decisions,
 *    driven by the registry's `credential.realShape` so the per-agent switch has
 *    one home;
 *  - the box→host extract (`extractCredentials`) expressed against the
 *    `SyncTransport.readText` seam, so cloud's `extractCloudAgentCredentials`
 *    becomes a thin transport-injecting wrapper;
 *  - the seed-once marker name (`SEED_MARKER`) shared by the cloud volume seed.
 *
 * What deliberately does NOT live here (yet): the *seed* mechanisms. Docker
 * seeds claude via a throwaway root helper container that bidirectionally syncs
 * the shared config volume with the host backup (`syncClaudeCredentials`,
 * `SYNC_SCRIPT`) — it predates any running box, so it has no `SyncTransport`
 * (box-bound) analog and no polymorphic caller; codex/opencode ride the whole-
 * dir volume rsync. Cloud seeds via `seedCredentialsOne` (marker/force gate +
 * `uploadFile` + a volume-vs-ephemeral extract split). Those stay in their
 * providers; their transport-seam collapse folds into the Phase 7 driver, the
 * same call carry's apply mechanism and skills' box→host pull already made.
 */

import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentCredential, AgentSyncSpec, SyncTransport } from '@agentbox/core';
import { AGENT_SYNC_SPECS, resolveAgentSpec } from '../registry.js';
import type { AgentId } from '@agentbox/core';

/** Agents whose credentials we extract from a box back to the host. Mirrors `AgentId`. */
export type CredentialAgentKind = AgentId;

/**
 * Marker filename written inside a cloud agent's credentials subpath recording
 * when we last seeded it (a single ISO-8601 timestamp on disk). Absent marker =
 * first time on this volume → seed. Volume/idempotency-only: ephemeral cloud
 * backends can't persist it and push every create; docker uses a content check
 * (real-vs-empty) instead of a marker.
 */
export const SEED_MARKER = '.agentbox-seeded-at';

/**
 * Host backup of the claude OAuth blob — the registry is the single source of
 * truth. Claude always declares a credential; the `?? ''` is the type's, not a
 * real case (an empty path simply fails the `readFile` below).
 */
const CLAUDE_HOST_BACKUP = resolveAgentSpec('claude').credential?.hostBackup ?? '';

/**
 * True iff `text` looks like a real (usable) credential for `agent`, not an
 * empty/placeholder file. Used so the box→host extract never clobbers a good
 * host backup with an empty box file. The per-agent shape comes from the
 * registry (`credential.realShape`): claude requires a non-empty
 * `claudeAiOauth.refreshToken`; codex/opencode auth files just have to parse as
 * a non-empty JSON object. Unknown agents fall back to the JSON-object check
 * (never throws — matches the pre-registry `if (agent === 'claude')` switch).
 */
export function isRealAgentCredential(agent: CredentialAgentKind, text: string): boolean {
  const spec = AGENT_SYNC_SPECS.find((s) => s.id === agent);
  return isRealCredentialShape(spec?.credential?.realShape, text);
}

/**
 * {@link isRealAgentCredential} for a caller that already holds the spec (and
 * may hold one the global registry does not have). An absent shape falls back
 * to the non-empty JSON object check.
 */
export function isRealCredentialShape(
  realShape: AgentCredential['realShape'] | undefined,
  text: string,
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null) return false;
  if (realShape === 'claude-oauth') {
    const rt = (parsed as { claudeAiOauth?: { refreshToken?: unknown } }).claudeAiOauth
      ?.refreshToken;
    return typeof rt === 'string' && rt.length > 0;
  }
  return Object.keys(parsed as Record<string, unknown>).length > 0;
}

/**
 * True iff the claude host backup file holds a real OAuth blob (a non-empty
 * `claudeAiOauth.refreshToken`). Used to decide whether to offer an interactive
 * sign-in before creating a box. Tolerant of a missing or garbage file — returns
 * false.
 */
export async function hostBackupHasCredentials(
  path: string = CLAUDE_HOST_BACKUP,
): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as {
      claudeAiOauth?: { refreshToken?: unknown };
    };
    const rt = parsed?.claudeAiOauth?.refreshToken;
    return typeof rt === 'string' && rt.length > 0;
  } catch {
    return false;
  }
}

export interface ExtractCredentialsOptions {
  onLog?: (line: string) => void;
  /** Override host backup paths per agent (tests). Defaults to the registry `hostBackup`. */
  backups?: Partial<Record<AgentId, string>>;
  /**
   * Agents to leave alone: those on a NAMED LLM account, whose in-box login is
   * not the default's and must never be written over the legacy backup.
   */
  skip?: readonly string[];
}

/**
 * Extract each agent's login credential from a running box back to the host
 * backups under `~/.agentbox/`, so the next box (seeded from those backups)
 * inherits the login. The provider-neutral core of docker's
 * `syncClaudeCredentials` extract direction and cloud's
 * `extractCloudAgentCredentials`, expressed against `transport.readText`.
 *
 * Reads the canonical in-box path (`credential.boxAbsPath`) via
 * `transport.readText`; only writes the host backup (mode 0600) when the content
 * passes `isRealAgentCredential`, so an empty / not-logged-in box never clobbers
 * a good backup. Best-effort per agent (never throws). Returns the agents whose
 * backup was updated.
 */
export async function extractCredentials(
  transport: SyncTransport,
  opts: ExtractCredentialsOptions = {},
): Promise<AgentId[]> {
  const log = opts.onLog ?? (() => {});
  const extracted: AgentId[] = [];
  for (const spec of AGENT_SYNC_SPECS) {
    if (opts.skip?.includes(spec.id)) continue;
    // No credential declared → nothing on the box to read and nowhere on the
    // host to put it. Skipped before the `readText`, so a credential-less agent
    // costs no round-trip per box.
    if (!spec.credential) continue;
    const hostBackup = opts.backups?.[spec.id] ?? spec.credential.hostBackup;
    try {
      // `readText` is `cat <path> 2>/dev/null` with noRetry → null on a missing
      // file; tolerate that silently. `!text` also covers an empty stdout.
      const text = await transport.readText(spec.credential.boxAbsPath);
      if (!text || !isRealAgentCredential(spec.id, text)) continue;
      await mkdir(dirname(hostBackup), { recursive: true });
      await writeFile(hostBackup, text, { mode: 0o600 });
      await chmod(hostBackup, 0o600).catch(() => {});
      extracted.push(spec.id);
      log(`extracted ${spec.id} login from box to ${hostBackup}`);
    } catch (err) {
      log(
        `WARN: ${spec.id} credential extract failed (${err instanceof Error ? err.message : String(err)}) — skipping`,
      );
    }
  }
  return extracted;
}

// ---------------------------------------------------------------------------
// credential fan-out (box → host backup → other boxes)
// ---------------------------------------------------------------------------

/** Wire payload of the ctl watcher's `credentials-updated` relay event. */
export interface CredentialsUpdate {
  agent: CredentialAgentKind;
  /** The decoded credential file content. */
  content: string;
}

/** Refuse absurd payloads before parsing (a credential file is ~1-5 KB). */
const MAX_CREDENTIAL_BYTES = 256 * 1024;

/**
 * Parse + validate a `credentials-updated` event payload. Returns null for
 * anything malformed: unknown agent, oversized/undecodable content, or a blob
 * that fails the agent's `isRealAgentCredential` shape.
 */
export function parseCredentialsUpdate(payload: unknown): CredentialsUpdate | null {
  if (payload === null || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const agent = obj['agent'];
  // Unknown agent, or one that declares no credential: there is no host backup
  // to write and no fan-out to run, so an event naming it is malformed.
  // Rejecting here keeps every writer below total.
  if (typeof agent !== 'string' || !AGENT_SYNC_SPECS.some((s) => s.id === agent && s.credential))
    return null;
  const b64 = obj['contentBase64'];
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length > MAX_CREDENTIAL_BYTES) return null;
  let content: string;
  try {
    content = Buffer.from(b64, 'base64').toString('utf8');
  } catch {
    return null;
  }
  if (!isRealAgentCredential(agent as CredentialAgentKind, content)) return null;
  return { agent: agent as CredentialAgentKind, content };
}

/**
 * The finite number at `path` in a JSON blob, or null.
 *
 * Generic on purpose: this used to be `claudeAiOauth.expiresAt` inlined behind a
 * role-shaped name, so the naming guard could not see it and any other agent
 * with an OAuth expiry got `null` and fell through to last-writer-wins.
 */
export function jsonNumberAt(text: string, path: readonly string[]): number | null {
  try {
    let cur: unknown = JSON.parse(text);
    for (const key of path) {
      if (!cur || typeof cur !== 'object') return null;
      cur = (cur as Record<string, unknown>)[key];
    }
    return typeof cur === 'number' && Number.isFinite(cur) ? cur : null;
  } catch {
    return null;
  }
}

function jsonStringAt(text: string, path: readonly string[]): string | null {
  try {
    let cur: unknown = JSON.parse(text);
    for (const key of path) {
      if (!cur || typeof cur !== 'object') return null;
      cur = (cur as Record<string, unknown>)[key];
    }
    return typeof cur === 'string' && cur.length > 0 ? cur : null;
  } catch {
    return null;
  }
}

/**
 * True when two blobs of `agent` name different owners: a declared identity
 * path both carry holds different values. A path either blob lacks proves
 * nothing (an older agent version, a hand-written file), so it never refuses.
 */
export function credentialIdentityMismatch(
  agent: CredentialAgentKind,
  a: string,
  b: string,
): boolean {
  return credentialIdentityMatch(resolveAgentSpec(agent), a, b) === false;
}

/**
 * Whether two blobs of the agent `spec` name the SAME owner: true when at least
 * one declared identity path is present in both and every path present in both
 * agrees; false on any disagreement; undefined when no declared path is present
 * in both (nothing to compare). Takes the spec, not an id, so a test or a
 * plugin spec outside the registry works. Pure.
 */
export function credentialIdentityMatch(
  spec: Pick<AgentSyncSpec, 'credential'>,
  a: string,
  b: string,
): boolean | undefined {
  let compared = false;
  for (const path of spec.credential?.identity?.jsonPaths ?? []) {
    const x = jsonStringAt(a, path);
    const y = jsonStringAt(b, path);
    if (x === null || y === null) continue;
    if (x !== y) return false;
    compared = true;
  }
  return compared ? true : undefined;
}

/** {@link shouldAcceptBoxCredentialUpdate}'s reason for a login that does not say whose it is. */
export const IDENTITY_UNVERIFIABLE = 'identity unverifiable';

/**
 * Whether `text` says whose login it is: at least one identity field the agent
 * declares (true when it declares none). One is enough: a login that keeps any
 * of them is compared on it.
 */
export function credentialHasIdentity(
  spec: Pick<AgentSyncSpec, 'credential'>,
  text: string,
): boolean {
  const paths = spec.credential?.identity?.jsonPaths ?? [];
  return paths.length === 0 || paths.some((p) => jsonStringAt(text, p) !== null);
}

/**
 * The gate for a login a BOX posted after a refresh (the relay's fan-out).
 * Stricter than {@link shouldAcceptCredentialUpdate}: for an agent that
 * declares identity fields (claude, codex), a login without them is refused
 * outright, so a foreign login with the fields stripped can never pass on its
 * expiry alone. A stored copy without them (a Keychain-derived login, an old
 * Daytona default file) takes one that has them only when `ownerOwnsAccount`
 * (the source box's owner owns the account); from then on the stored copy
 * names its owner and the strict check applies. Agents that declare no
 * identity fields (opencode, pi, plugins without `identity`) keep the plain
 * newest-wins gate: neither side can ever carry them.
 */
export function shouldAcceptBoxCredentialUpdate(
  agent: CredentialAgentKind,
  incoming: string,
  existing: string | null,
  opts: { ownerOwnsAccount: boolean },
): { accept: boolean; reason: string } {
  const spec = resolveAgentSpec(agent);
  if ((spec.credential?.identity?.jsonPaths ?? []).length > 0) {
    if (!credentialHasIdentity(spec, incoming)) {
      return { accept: false, reason: IDENTITY_UNVERIFIABLE };
    }
    if (existing !== null && !credentialHasIdentity(spec, existing)) {
      if (!opts.ownerOwnsAccount) return { accept: false, reason: IDENTITY_UNVERIFIABLE };
    } else if (
      existing !== null &&
      credentialIdentityMatch(spec, incoming, existing) === undefined
    ) {
      // Both name an owner, but on no common field: nothing proves they agree.
      return { accept: false, reason: IDENTITY_UNVERIFIABLE };
    }
  }
  return shouldAcceptCredentialUpdate(agent, incoming, existing);
}

/** The agent's declared freshness value for a blob, or null when it declares none. */
export function credentialFreshness(agent: CredentialAgentKind, text: string): number | null {
  const path = resolveAgentSpec(agent).credential?.freshness?.jsonPath;
  return path ? jsonNumberAt(text, path) : null;
}

/** The `exp` claim of a JWT, in ms epoch, or null. Decoded, never verified. */
function jwtExpMs(token: unknown): number | null {
  if (typeof token !== 'string') return null;
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown;
    const exp = (claims as { exp?: unknown } | null)?.exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * When a credential blob's access token expires (ms epoch), or null when it
 * can't be told: the agent's declared freshness field, else the `exp` of an
 * OAuth access-token JWT stored as `tokens.access_token` (the auth.json shape
 * that declares no freshness field). Ordering only — two copies of a login
 * compare by it, the later one is the one a refresh produced.
 */
export function credentialExpiry(agent: CredentialAgentKind, text: string): number | null {
  const declared = credentialFreshness(agent, text);
  if (declared !== null) return declared;
  try {
    const parsed = JSON.parse(text) as { tokens?: { access_token?: unknown } } | null;
    return jwtExpMs(parsed?.tokens?.access_token);
  } catch {
    return null;
  }
}

/**
 * `claudeAiOauth.refreshTokenExpiresAt` (ms epoch) of a claude blob, or null.
 * The refresh token's own life (~30 days from the original sign-in) — the field
 * that says whether the login is still renewable, unlike `expiresAt`.
 */
export function oauthRefreshExpiresAt(text: string): number | null {
  return jsonNumberAt(text, ['claudeAiOauth', 'refreshTokenExpiresAt']);
}

/**
 * Newest-wins acceptance gate for an incoming credential vs the current host
 * backup. Claude blobs carry `expiresAt`, which strictly increases on every
 * OAuth refresh (verified live) — accept only a strictly newer one. Codex /
 * opencode auth files carry no ordering field: accept whenever the content
 * differs (last-writer-wins). Identical content is always a no-op.
 */
/** `shouldAcceptCredentialUpdate`'s reason for a blob owned by another login. */
export const IDENTITY_MISMATCH = 'identity mismatch';

export function shouldAcceptCredentialUpdate(
  agent: CredentialAgentKind,
  incoming: string,
  existing: string | null,
): { accept: boolean; reason: string } {
  // Another login under this account's name: a box that switched accounts
  // while a refresh of its old login was in flight, or a post that raced the
  // switch. Newer or not, it must never replace this account's login.
  if (existing !== null && credentialIdentityMismatch(agent, incoming, existing)) {
    return { accept: false, reason: IDENTITY_MISMATCH };
  }
  const path = resolveAgentSpec(agent).credential?.freshness?.jsonPath;
  // No freshness field (codex's auth.json): order by the access token's JWT
  // `exp` when both carry one. A refresh rotates the refresh token, so an
  // older copy that merely differs is dead: content-changed would take it
  // over the live one (the custody seed, a stale box's post).
  if (!path && existing !== null && existing !== incoming) {
    const mine = credentialExpiry(agent, incoming);
    const theirs = credentialExpiry(agent, existing);
    if (mine !== null && theirs !== null) {
      return mine > theirs
        ? { accept: true, reason: 'newer access token' }
        : { accept: false, reason: 'not newer than backup' };
    }
  }
  return shouldAcceptCredentialBlob(path, incoming, existing);
}

/**
 * {@link shouldAcceptCredentialUpdate} for a caller that already holds the
 * spec's `credential.freshness.jsonPath` (or a spec the global registry lacks).
 */
export function shouldAcceptCredentialBlob(
  path: readonly string[] | undefined,
  incoming: string,
  existing: string | null,
): { accept: boolean; reason: string } {
  if (existing === null) return { accept: true, reason: 'no existing backup' };
  if (existing === incoming) return { accept: false, reason: 'unchanged' };
  if (path) {
    const field = path.join('.');
    const incomingExp = jsonNumberAt(incoming, path);
    const existingExp = jsonNumberAt(existing, path);
    if (incomingExp === null) return { accept: false, reason: `incoming blob has no ${field}` };
    if (existingExp !== null && incomingExp <= existingExp) {
      return { accept: false, reason: 'not newer than backup' };
    }
    return { accept: true, reason: `newer ${field}` };
  }
  return { accept: true, reason: 'content changed' };
}

/** Atomically write an agent's host credential backup (0600, tmp + rename). */
export async function writeCredentialBackup(
  agent: CredentialAgentKind,
  content: string,
  opts: { backupPath?: string } = {},
): Promise<void> {
  const path = opts.backupPath ?? resolveAgentSpec(agent).credential?.hostBackup;
  // An agent with no credential has no backup file. Reaching here means a caller
  // skipped a gate (`parseCredentialsUpdate` and `extractCredentials` both drop
  // these agents), so say so rather than writing to `undefined`.
  if (path === undefined) {
    throw new Error(`agent '${agent}' declares no credential — there is no host backup to write`);
  }
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${String(process.pid)}`;
  await writeFile(tmp, content, { mode: 0o600 });
  await rename(tmp, path);
  await chmod(path, 0o600).catch(() => {});
}

/** Read an agent's host credential backup, or null when absent. */
export async function readCredentialBackup(
  agent: CredentialAgentKind,
  opts: { backupPath?: string } = {},
): Promise<string | null> {
  const path = opts.backupPath ?? resolveAgentSpec(agent).credential?.hostBackup;
  // No credential declared ⇒ no backup, which reads the same as "absent".
  if (path === undefined) return null;
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Push a credential blob into a live box at the agent's canonical path over a
 * `SyncTransport`, normalizing owner to the box user and mode to 0600. The
 * chown/chmod runs as the transport's default exec user first and falls back
 * to sudo (upload primitives on some backends write as root; the box user has
 * passwordless sudo). Never hardcode uid 1000 — the vscode uid varies per
 * provider.
 */
/**
 * The host's current credential for `agent`, or null when there isn't a usable
 * one. Prefers the `~/.agentbox/<agent>-credentials.json` backup (the
 * newest-wins copy the relay's fan-out maintains) over the tool's real path,
 * which may hold an older token.
 *
 * Shape-validated, so a placeholder or a half-written file is treated as
 * absent rather than pushed into a box where it would fail confusingly.
 */
export async function resolveHostCredential(agent: CredentialAgentKind): Promise<string | null> {
  const spec = resolveAgentSpec(agent);
  // The agent declares no host-side credential, so there is no backup AND no
  // tool path to fall back to.
  if (!spec.credential) return null;
  const backup = await readCredentialBackup(agent);
  if (backup !== null && isRealAgentCredential(agent, backup)) return backup;

  const source = spec.staticPaths[0];
  if (!source) return null;
  const real = join(homedir(), ...source.hostHomeRel, spec.credential.boxRelPath);
  try {
    const text = await readFile(real, 'utf8');
    return isRealAgentCredential(agent, text) ? text : null;
  } catch {
    return null;
  }
}

/**
 * The host FILE an agent's credential should be read from, with its text.
 *
 * `resolveHostCredential` prefers the backup unconditionally, which is right
 * for the fan-out (a rotating agent keeps the backup newest) but wrong for a
 * seed of a codex-shaped login: the host's own `codex` refreshes its real file
 * and nothing copies that into the backup, so the backup can be days older.
 * Candidates that pass the shape gate are ordered by the agent's `freshness`
 * rule when it declares one, and by mtime otherwise — the closest generic proxy
 * for "most recently refreshed".
 */
export async function resolveHostCredentialFile(
  agent: CredentialAgentKind,
  /** Injectable for tests: the files to consider, in place of backup + real path. */
  opts: { candidates?: readonly string[] } = {},
): Promise<{ path: string; text: string } | null> {
  const spec = resolveAgentSpec(agent);
  if (!spec.credential) return null;
  const source = spec.staticPaths[0];
  const candidates = opts.candidates ?? [
    spec.credential.hostBackup,
    ...(source ? [join(homedir(), ...source.hostHomeRel, spec.credential.boxRelPath)] : []),
  ];
  const valid: { path: string; text: string; mtimeMs: number }[] = [];
  for (const path of candidates) {
    try {
      const text = await readFile(path, 'utf8');
      if (!isRealAgentCredential(agent, text)) continue;
      valid.push({ path, text, mtimeMs: (await stat(path)).mtimeMs });
    } catch {
      // absent or unreadable: not a candidate
    }
  }
  if (valid.length === 0) return null;
  const freshness = spec.credential.freshness?.jsonPath;
  valid.sort((a, b) => {
    if (freshness) {
      const fa = jsonNumberAt(a.text, freshness) ?? -Infinity;
      const fb = jsonNumberAt(b.text, freshness) ?? -Infinity;
      if (fa !== fb) return fb - fa;
    }
    return b.mtimeMs - a.mtimeMs;
  });
  const best = valid[0]!;
  return { path: best.path, text: best.text };
}

/**
 * Write `content` as the box's own copy of `agent`'s credential.
 *
 * Staged next to the file and renamed ONTO the path, never written through it:
 * the bake symlinks the path into the cloud credentials mount, which on
 * Daytona is the account's subpath of a volume other boxes share, so writing
 * through the link would move every box on that account (a login switch) or
 * hand them one box's copy. Renaming replaces the link with a box-local file,
 * the same thing claude's own refresh does (docs/hot-switch-subscriptions-plan.md).
 */
export async function pushCredentialToBox(
  transport: SyncTransport,
  agent: CredentialAgentKind,
  content: string,
): Promise<void> {
  const abs = resolveAgentSpec(agent).credential?.boxAbsPath;
  // Same reasoning as `writeCredentialBackup`: no declared credential means no
  // canonical in-box path, so there is nowhere to push. A caller that got here
  // skipped its gate.
  if (abs === undefined) {
    throw new Error(
      `agent '${agent}' declares no credential — there is nothing to push into a box`,
    );
  }
  const dir = abs.slice(0, abs.lastIndexOf('/'));
  // Unique per push: two writers (a switch and a fan-out) must not share a stage.
  const staged = `${abs}.agentbox-push-${randomBytes(4).toString('hex')}`;
  const stage = await mkdtemp(join(tmpdir(), 'agentbox-cred-push-'));
  try {
    const tmp = join(stage, 'credential');
    await writeFile(tmp, content, { mode: 0o600 });
    const mk = await transport.exec(['sh', '-c', `mkdir -p '${dir}'`]);
    if (mk.exitCode !== 0) {
      throw new Error(`mkdir ${dir} in box failed: ${mk.stderr.trim()}`);
    }
    await transport.pushFile(tmp, staged);
    const normalize = `chown "$(id -un):" '${staged}' && chmod 600 '${staged}'`;
    // Replace `abs` itself even when it is a symlink to a directory: GNU `mv -T`, BSD `mv -h`
    // (a macOS box).
    const noFollow = `$([ "$(uname)" = Darwin ] && echo -fh || echo -fT)`;
    const place = await transport.exec([
      'sh',
      '-c',
      `{ { ${normalize}; } 2>/dev/null || sudo sh -c "${normalize.replaceAll('"', '\\"')}"; } && mv ${noFollow} '${staged}' '${abs}'`,
    ]);
    if (place.exitCode !== 0) {
      // Some transports (Daytona) return the combined output as stdout.
      const out = [place.stderr, place.stdout]
        .map((x) => x.trim())
        .filter(Boolean)
        .join('\n');
      await transport.exec(['rm', '-f', staged]).catch(() => undefined);
      throw new Error(`placing ${abs} in box failed: ${out}`);
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
