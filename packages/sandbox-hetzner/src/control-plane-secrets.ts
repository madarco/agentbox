/**
 * The control box's data-volume `secrets.env`, as `hub deploy` / `hub update`
 * write it.
 *
 * The file is shared: the deploy uploads the PC's provider credentials (and the
 * hub's GitHub token) into it, but the hub writes it too (provider logins mirrored
 * from a PC, owner-only switches and tokens set through the API, lines added by
 * hand on the VPS). So an update merges into the box's copy instead of replacing
 * it, and only rewrites the keys it uploads.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Provider credentials the resident worker needs to provision cloud boxes. Only
// these keys are copied from the host `~/.agentbox/secrets.env` — never the whole
// file (it may hold unrelated secrets). This is the exact set each provider's
// `env-loader.ts` reads (`E2B_KEYS`/`HETZNER_KEYS`/`DAYTONA_KEYS`/`VERCEL_KEYS`/
// `DIGITALOCEAN_KEYS`) MINUS `VERCEL_AUTH_SOURCE` (see below) — that's the source
// of truth; `test/provider-secret-keys.test.ts` fails if this drifts from it (it
// once carried `DAYTONA_ORG_ID`, but the real key is `DAYTONA_ORGANIZATION_ID`, so
// JWT-mode Daytona shipped with no org id and failed at create). The parallel
// `PROVIDER_CRED_KEYS` in apps/hub (the "configured" badge) is a required-key
// subset of this; a key missing here shows the provider "not configured" remotely.
export const PROVIDER_SECRET_KEYS = [
  'HCLOUD_TOKEN',
  'HCLOUD_ENDPOINT',
  'E2B_API_KEY',
  'E2B_DOMAIN',
  'DAYTONA_API_KEY',
  'DAYTONA_JWT_TOKEN',
  'DAYTONA_ORGANIZATION_ID',
  'DAYTONA_API_URL',
  'DAYTONA_TARGET',
  // Vercel: only the ACCESS-TOKEN keys travel. A CLI-login setup keeps the token
  // in the Vercel CLI store (not secrets.env) and marks it with
  // VERCEL_AUTH_SOURCE — deliberately NOT copied, since there's no vercel CLI on
  // the control box, so copying the marker without a token would falsely show
  // "configured" and then fail at create time. Set a VERCEL_TOKEN (or use the hub
  // Settings form) to run vercel from the control box.
  'VERCEL_TOKEN',
  'VERCEL_OIDC_TOKEN',
  'VERCEL_TEAM_ID',
  'VERCEL_PROJECT_ID',
  'DIGITALOCEAN_TOKEN',
  'DIGITALOCEAN_API_URL',
] as const;

/** The hub's own GitHub token, shipped next to the provider credentials. */
export const HUB_GIT_TOKEN_KEY = 'GH_TOKEN';

const ENV_KEY_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/** The key a `KEY=value` / `export KEY=value` line sets; null for comments, blanks, junk. */
function lineKey(line: string): string | null {
  return ENV_KEY_RE.exec(line)?.[1] ?? null;
}

/** Filter a `secrets.env` body down to just the allowlisted provider-cred lines. Pure — unit-testable. */
export function filterProviderSecrets(body: string): string {
  const allow = new Set<string>(PROVIDER_SECRET_KEYS);
  const out: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const stripped = line.startsWith('export ') ? line.slice('export '.length) : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (allow.has(key)) out.push(`${key}=${stripped.slice(eq + 1)}`);
  }
  return out.length > 0 ? out.join('\n') + '\n' : '';
}

/**
 * Which keys one upload of a key replaces: its provider's whole set, so the PC's
 * login for a provider supersedes the box's the way a local login does
 * (`writeManagedSecrets` strips the provider's other keys) — a PC that moved
 * Daytona from a JWT to an API key must not leave the old JWT on the box.
 * Providers are grouped by key prefix (`DAYTONA_*`, `VERCEL_*`, …).
 */
function replacedGroup(key: string): readonly string[] {
  if (!(PROVIDER_SECRET_KEYS as readonly string[]).includes(key)) return [key];
  const prefix = key.slice(0, key.indexOf('_') + 1);
  return PROVIDER_SECRET_KEYS.filter((k) => k.startsWith(prefix));
}

/**
 * Merge the deploy's upload into the control box's existing `secrets.env`.
 *
 * - A key the upload carries replaces the box's line in place (first occurrence;
 *   later duplicates are dropped), or is appended when the box has none.
 * - The box's other keys from the same provider are dropped (see `replacedGroup`).
 * - A provider the upload does not mention at all keeps the box's keys: the hub
 *   can hold credentials the PC never had (a login made from the hub's Settings
 *   page), and a missing PC key is not a request to delete it there. The same
 *   goes for `GH_TOKEN` when the deploy env has none.
 * - Every other line (unmanaged keys, comments, blanks) is kept verbatim, in order.
 *
 * `upload` is the `KEY=value` body the deploy built (`filterProviderSecrets` +
 * the git token). Pure — unit-testable.
 */
export function mergeControlPlaneSecrets(existing: string, upload: string): string {
  const incoming = new Map<string, string>();
  for (const line of upload.split(/\r?\n/)) {
    const key = lineKey(line);
    if (key) incoming.set(key, line.trim().replace(/^export\s+/, ''));
  }
  const replaced = new Set<string>();
  for (const key of incoming.keys()) for (const k of replacedGroup(key)) replaced.add(k);

  const lines = existing.length > 0 ? existing.split(/\r?\n/) : [];
  // A trailing newline splits into a final '' — not a blank line of the file.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const out: string[] = [];
  const written = new Set<string>();
  for (const line of lines) {
    const key = lineKey(line);
    if (key === null || !replaced.has(key)) {
      out.push(line);
      continue;
    }
    const next = incoming.get(key);
    if (next !== undefined && !written.has(key)) {
      out.push(next);
      written.add(key);
    }
  }
  for (const [key, line] of incoming) if (!written.has(key)) out.push(line);
  return out.length > 0 ? out.join('\n') + '\n' : '';
}

/** The remote calls `installControlPlaneSecrets` makes. A seam for tests. */
export interface ControlPlaneSecretsIo {
  exec(cmd: string): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  upload(localPath: string, remotePath: string): Promise<void>;
}

/** Single-quote a value for a remote `sh -c` command line. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Merge `upload` into the remote `secrets.env` at `remotePath`.
 *
 * Reads the box's copy right before writing, so a key the running hub wrote a
 * moment ago is kept; a read that fails (as opposed to a file that is not there
 * yet) aborts instead of writing, since writing the upload alone would drop
 * every key on the box. The write is a temp file + `mv`, mode 0600, so the hub
 * never reads a half-written file. Leaves the file untouched when the merge
 * changes nothing. Returns whether it wrote. Never logs a value.
 */
export async function installControlPlaneSecrets(
  io: ControlPlaneSecretsIo,
  remotePath: string,
  upload: string,
): Promise<boolean> {
  const q = shQuote(remotePath);
  const read = await io.exec(`if [ -e ${q} ]; then cat ${q}; fi`);
  if (read.exitCode !== 0) {
    throw new Error(
      `could not read ${remotePath} on the control box (exit ${String(read.exitCode)}): ${read.stderr.trim()} — left it as it was`,
    );
  }
  const merged = mergeControlPlaneSecrets(read.stdout, upload);
  // sshExec trims the final newline off stdout, so compare without it.
  if (merged.replace(/\n$/, '') === read.stdout.replace(/\n$/, '')) return false;

  const staging = await mkdtemp(join(tmpdir(), 'agentbox-cp-secrets-'));
  try {
    const local = join(staging, 'secrets.env');
    await writeFile(local, merged, { mode: 0o600 });
    const next = `${remotePath}.agentbox-new`;
    await io.upload(local, next);
    const mv = await io.exec(`chmod 600 ${shQuote(next)} && mv -f ${shQuote(next)} ${q}`);
    if (mv.exitCode !== 0) {
      await io.exec(`rm -f ${shQuote(next)}`);
      throw new Error(
        `could not replace ${remotePath} on the control box (exit ${String(mv.exitCode)}): ${mv.stderr.trim()}`,
      );
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return true;
}
