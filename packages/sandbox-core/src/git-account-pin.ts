/**
 * The git half of per-owner GitHub accounts on a control-box hub
 * (docs/hub-git-accounts-plan.md), kept here so every package that spawns git
 * for a repo the hub trusts can pin it: the relay, the docker and cloud
 * providers' host-side seeding. The accounts store and the credential helper
 * live in `@agentbox/relay`.
 *
 * A pin names the repo a spawn acts for as `<host>/<owner>`; the hub's
 * credential helper hands out an account's token only when the request's own
 * owner maps to the same account as the pin. Inert (empty) unless the hub
 * turned the feature on for this process.
 */
import { execFile } from 'node:child_process';
import { repoKey } from '@agentbox/config';
import { isHubWorkerClone } from './project-slug.js';

/** Env the hub sets once the feature is active; its value is the accounts file. */
export const GIT_ACCOUNTS_FILE_ENV = 'AGENTBOX_GIT_ACCOUNTS_FILE';
/** `<host>/<owner>` of the repo a spawn acts for, or `-` for "default only". */
export const GIT_ACCOUNT_PIN_ENV = 'AGENTBOX_GIT_ACCOUNT_PIN';

/** `{host, owner}` (lowercase, no port) of a remote URL, or null (a path, junk). */
export function remoteHostOwner(url: string | undefined): { host: string; owner: string } | null {
  const key = repoKey(url ?? '');
  if (!key) return null;
  const [host, owner] = key.split('/');
  return host && owner ? { host, owner } : null;
}

/** The pin for a spawn acting for `repoUrl`: `<host>/<owner>`, or `-`. */
export function gitAccountPin(repoUrl: string | undefined): string {
  const ho = remoteHostOwner(repoUrl);
  return ho ? `${ho.host}/${ho.owner}` : '-';
}

/** The pin as env (`{}` when the feature is off in `env`). */
export function gitAccountPinEnv(
  repoUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const file = env[GIT_ACCOUNTS_FILE_ENV];
  if (typeof file !== 'string' || file.length === 0) return {};
  return { [GIT_ACCOUNT_PIN_ENV]: gitAccountPin(repoUrl) };
}

/**
 * The pin for git run in a host checkout, from that checkout's `origin`, but
 * ONLY for a clone the hub made itself (`agentbox-hub-worker-*`, private to the
 * hub, whose origin it set from the create request). Any other checkout's
 * `.git/config` may be shared read-write with docker boxes, which could rewrite
 * `origin` to choose an account: those get `-` (default only). `{}` when the
 * feature is off.
 */
export async function gitAccountPinEnvForRepo(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  if (Object.keys(gitAccountPinEnv(undefined, env)).length === 0) return {};
  if (!isHubWorkerClone(dir)) return { [GIT_ACCOUNT_PIN_ENV]: '-' };
  const origin = await new Promise<string>((resolve) => {
    execFile('git', ['-C', dir, 'remote', 'get-url', 'origin'], { timeout: 5_000 }, (err, out) =>
      resolve(err ? '' : String(out).trim()),
    );
  });
  return gitAccountPinEnv(origin, env);
}
