/**
 * The token `hub setup` gives the control box (`hub.gitAuth=gh`), registered
 * on the hub as a git account (`source: hub-default`) for the person deploying
 * it. On a hub with users the default credential serves nobody, so without
 * this every repo would need a `hub git-account add` first. The hub adds the
 * owners itself: the token's login, its organizations and the owners of known
 * repos it can push to, never one another account serves.
 *
 * Best-effort, like the rest of the end-of-setup steps: a hub that predates
 * the source keeps the default token, and the hub's own boot upgrade covers it
 * once it is updated.
 */
import { readFile } from 'node:fs/promises';
import { log } from '@clack/prompts';
import type { HubApiClient } from './hub-api-client.js';
import { HubApiError } from './hub-api-client.js';

export interface HubDefaultGitToken {
  token: string;
  /** The GitHub host the token belongs to (github.com, a GHES host). */
  host: string;
}

/** `GH_TOKEN` (and `GH_HOST`, else github.com) from the deploy env `hub setup` wrote. */
export async function readDeployEnvGitToken(envPath: string): Promise<HubDefaultGitToken | null> {
  let body: string;
  try {
    body = await readFile(envPath, 'utf8');
  } catch {
    return null;
  }
  const value = (key: string): string | undefined => {
    for (const raw of body.split(/\r?\n/)) {
      const m = new RegExp(`^(?:export\\s+)?${key}=(.*)$`).exec(raw.trim());
      if (m) return m[1]!.trim().replace(/^(['"])(.*)\1$/, '$2');
    }
    return undefined;
  };
  const token = value('GH_TOKEN');
  if (!token) return null;
  return { token, host: (value('GH_HOST') ?? '').toLowerCase() || 'github.com' };
}

/** An older hub refuses the source as an unknown value. */
function sourceUnknown(e: unknown): boolean {
  return (
    e instanceof HubApiError && e.code === 'invalid_request' && /source must be/.test(e.message)
  );
}

/** A hub without users: its default token already serves every repo. */
function hubWithoutUsers(e: unknown): boolean {
  return e instanceof HubApiError && e.code === 'conflict' && /has no users/.test(e.message);
}

/**
 * Whether the hub's own start-up upgrade will try again: only after a failure
 * that left nothing settled (the hub or GitHub did not answer). Not for a
 * refused token, every owner already taken, or a hub where accounts are off.
 */
function retriedAtNextStart(e: unknown): boolean {
  if (!(e instanceof HubApiError)) return true;
  if (e.status >= 500) return true;
  return e.code === 'conflict' && /could not check the token/.test(e.message);
}

export async function registerHubDefaultGitAccount(
  client: Pick<HubApiClient, 'addGitAccount'>,
  git: HubDefaultGitToken,
): Promise<'added' | 'unsupported' | 'not-needed' | 'failed'> {
  try {
    const r = await client.addGitAccount({
      host: git.host,
      owners: [],
      token: git.token,
      source: 'hub-default',
    });
    log.success(
      `Git account @${r.account.login} on ${r.account.host} serves ${r.account.owners.join(', ')} ` +
        '(your GitHub token; `agentbox hub git-account ls`)',
    );
    for (const w of r.warnings) log.warn(w);
    return 'added';
  } catch (e) {
    if (sourceUnknown(e)) return 'unsupported';
    if (hubWithoutUsers(e)) return 'not-needed';
    log.warn(
      `Could not register your GitHub token as a git account on the hub ` +
        `(${e instanceof Error ? e.message : String(e)}). ` +
        (retriedAtNextStart(e) ? 'The hub tries again at its next start; or run ' : 'Run ') +
        '`agentbox hub git-account add --owner <owner> --gh-user <login>`.',
    );
    return 'failed';
  }
}
