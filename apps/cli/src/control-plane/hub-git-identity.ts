/**
 * A git identity for boxes, offered at the moment a PC enrolls (`hub login`,
 * the end of `hub setup`/`deploy`).
 *
 * On a hub with users a box commits as its OWNER, so `hub login` sets the
 * enrolling person's own identity (`/me/git-identity`) when they have none: a
 * person who only uses the CLI would otherwise have none, and every create of
 * theirs would fail. On a hub without users it offers this PC's identity as the
 * hub's default (`/settings/git-identity`, with `ifUnset`): that one serves the
 * creates with no PC behind them (the web UI, the tray).
 */
import { execFileSync } from 'node:child_process';
import { parseGitIdentity, type GitIdentity } from '@agentbox/core';

function globalGitConfig(key: string): string | undefined {
  try {
    const v = execFileSync('git', ['config', '--global', key], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    return v.length > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

/** This PC's global identity (never a repo-local one, even with a repo at ~). */
export function readGlobalGitIdentity(): GitIdentity | undefined {
  const parsed = parseGitIdentity({
    name: globalGitConfig('user.name'),
    email: globalGitConfig('user.email'),
  });
  return parsed.ok ? parsed.value : undefined;
}

export type HubGitIdentityOffer =
  | { outcome: 'set'; identity: GitIdentity }
  | { outcome: 'kept'; identity: GitIdentity }
  /** This PC has no complete `user.name`/`user.email`. */
  | { outcome: 'no-local-identity' }
  /** A hub older than the setting (404), or one that refused the call. */
  | { outcome: 'unsupported'; status: number };

export async function offerHubGitIdentity(opts: {
  url: string;
  bearer: string;
  fetch?: typeof fetch;
  readIdentity?: () => GitIdentity | undefined;
}): Promise<HubGitIdentityOffer> {
  // The global identity, not whichever repo the command ran in: this is the
  // PC's identity, not a project's.
  const identity = (opts.readIdentity ?? readGlobalGitIdentity)();
  if (!identity) return { outcome: 'no-local-identity' };
  const { bodyOrEmpty, contractClient } = await import('./hub-contract-client.js');
  let refused: number | undefined;
  const api = contractClient(opts.url, {
    fetchImpl: opts.fetch,
    headers: () => ({ accept: 'application/json', authorization: `Bearer ${opts.bearer}` }),
    timeoutMs: 15_000,
    settle: (res) => {
      if (res.status === 200) return bodyOrEmpty(res);
      refused = res.status;
      throw new Error(`the hub answered ${String(res.status)}`);
    },
  });
  let body;
  try {
    body = await api.system.settings.setGitIdentity({ identity, ifUnset: true });
  } catch (err) {
    if (refused !== undefined) return { outcome: 'unsupported', status: refused };
    throw err;
  }
  const inForce = body.identity ?? identity;
  return body.unchanged ? { outcome: 'kept', identity: inForce } : { outcome: 'set', identity };
}

/** One log line for the offer, or null when there is nothing worth saying. */
export function describeHubGitIdentityOffer(r: HubGitIdentityOffer): string | null {
  switch (r.outcome) {
    case 'set':
      return `Boxes this hub builds without a PC behind them (web UI, tray) will commit as ${r.identity.name} <${r.identity.email}>. Change it on the hub's Settings page.`;
    case 'kept':
    case 'unsupported':
      return null;
    case 'no-local-identity':
      return "This computer has no global git user.name/user.email to offer as the hub's default commit identity; if the hub has none, set it on its Settings page.";
  }
}

export type OwnGitIdentityOffer =
  | { outcome: 'set-own'; identity: GitIdentity }
  /** They already have one; it is left as it is. */
  | { outcome: 'kept-own'; identity: GitIdentity }
  | { outcome: 'no-local-identity' }
  /** The hub refused or failed the call. */
  | { outcome: 'unsupported'; status: number }
  /** A hub without users (404): the hub default was offered instead. */
  | { outcome: 'hub-default'; result: HubGitIdentityOffer };

/** What `hub login` offers: the person's own identity, else the hub default. */
export async function offerOwnGitIdentity(opts: {
  url: string;
  bearer: string;
  fetch?: typeof fetch;
  readIdentity?: () => GitIdentity | undefined;
}): Promise<OwnGitIdentityOffer> {
  const read = opts.readIdentity ?? readGlobalGitIdentity;
  const api = await meClient(opts);
  const current = await api.get();
  // 404: a hub without users. 401: a hub from before devices could reach
  // their owner's own settings. Both get the hub default, as before.
  if (current.status === 404 || current.status === 401) {
    return {
      outcome: 'hub-default',
      result: await offerHubGitIdentity({ ...opts, readIdentity: read }),
    };
  }
  if (!current.body) return { outcome: 'unsupported', status: current.status };
  if (current.body.identity) return { outcome: 'kept-own', identity: current.body.identity };
  const identity = read();
  if (!identity) return { outcome: 'no-local-identity' };
  const put = await api.put(identity);
  return put.body
    ? { outcome: 'set-own', identity }
    : { outcome: 'unsupported', status: put.status };
}

/** `/me/git-identity` with a status instead of a throw. */
async function meClient(opts: { url: string; bearer: string; fetch?: typeof fetch }) {
  const { bodyOrEmpty, contractClient } = await import('./hub-contract-client.js');
  let status = 200;
  const api = contractClient(opts.url, {
    fetchImpl: opts.fetch,
    headers: () => ({ accept: 'application/json', authorization: `Bearer ${opts.bearer}` }),
    timeoutMs: 15_000,
    settle: (res) => {
      status = res.status;
      if (res.status === 200) return bodyOrEmpty(res);
      throw new Error(`the hub answered ${String(res.status)}`);
    },
  });
  const call = async <T>(fn: () => Promise<T>): Promise<{ status: number; body: T | null }> => {
    try {
      const body = await fn();
      return { status, body };
    } catch (err) {
      if (status !== 200) return { status, body: null };
      throw err;
    }
  };
  return {
    get: () => call(() => api.user.gitIdentity()),
    put: (identity: GitIdentity | null) => call(() => api.user.setGitIdentity({ identity })),
  };
}

/** Read or set the caller's own identity (`agentbox hub git-identity`). */
export async function ownGitIdentity(
  opts: { url: string; bearer: string; fetch?: typeof fetch },
  set?: GitIdentity | null,
): Promise<
  | {
      ok: true;
      identity: GitIdentity | null;
      /** Undefined from an older hub that does not say. */
      effective?: { name: string; email: string; source: string } | null;
    }
  | { ok: false; status: number }
> {
  const api = await meClient(opts);
  const r = set === undefined ? await api.get() : await api.put(set);
  if (!r.body) return { ok: false, status: r.status };
  return { ok: true, identity: r.body.identity, effective: r.body.effective };
}

/** One log line for the `hub login` offer, or null when there is nothing worth saying. */
export function describeOwnGitIdentityOffer(r: OwnGitIdentityOffer): string | null {
  switch (r.outcome) {
    case 'set-own':
      return `Your boxes will commit as ${r.identity.name} <${r.identity.email}> (from this computer's git config). Change it with \`agentbox hub git-identity\`.`;
    case 'kept-own':
      return null;
    case 'no-local-identity':
      return 'This computer has no git user.name/user.email, so the hub has no commit identity for you yet: set it with `agentbox hub git-identity --name <name> --email <email>` before you create a box.';
    case 'unsupported':
      return null;
    case 'hub-default':
      return describeHubGitIdentityOffer(r.result);
  }
}
