/**
 * `agentbox credentials` — this machine's subscriptions and keys
 * (docs/credentials-tui-plan.md): list, add, renew, make default, remove,
 * move a box. Bare on a terminal it is one table screen (cli-kit `tableSelect`):
 * the accounts as selectable rows under the add/defaults actions; every action
 * is also a subcommand for scripts. An account has one name, its id.
 *
 * Every action drives a hub's `/api/v1/accounts`. With a remote hub configured
 * that is the REMOTE hub (llm-accounts Phase 9: on a remote hub a subscription
 * belongs to the hub, and every PC sees one list); `--local` keeps this PC's
 * own store, which its docker boxes use. Signing a login in is the one step
 * that is not an API call: the agent's own OAuth flow runs in a throwaway
 * container here, as `agentbox <agent> login` does, and the login is then
 * imported into the remote hub.
 */
import { cancel, confirm, isCancel, log, note, outro, select, spinner, text } from '@clack/prompts';
import {
  accountConfigVolume,
  accountIdProblem,
  accountTokenProblem,
  isDefaultAccount,
  normalizeAccountName,
} from '@agentbox/core';
import { tableSelect } from '@agentbox/cli-kit';
import { homedir } from 'node:os';
import { loadEffectiveConfig, setConfigValue, unsetConfigValue } from '@agentbox/config';
import { accountDefaults, resolveAgentSpec } from '@agentbox/sandbox-core';
import { withHubClient } from '../control-plane/with-hub.js';
import type {
  HubApiAccount,
  HubApiAccountList,
  HubApiClient,
} from '../control-plane/hub-api-client.js';
import { agentLoginSpec, browserLoginProblem, runAgentLogin } from '../agents/command/login.js';
import { PASTED_KIND_NOUN, readPastedSecret } from '../lib/account-login.js';
import {
  fanOutLogin,
  fanOutLoginTo,
  localBoxesOnAccount,
  renewTargets,
} from '../lib/login-fanout.js';
import {
  ACCOUNT_HEADERS,
  KIND_TEXT,
  accountCells,
  accountRefText,
  identityText,
  limitsText,
  parseAccountRef,
  renderAccountsTable,
  renderDefaultsTable,
  sortAccounts,
  statusText,
  statusTone,
} from '../lib/credentials-view.js';

type Kind = HubApiAccount['kind'];

/** `credentials --local`: this PC's own store, even with a remote hub configured. */
let localOnly = false;
export function setCredentialsLocal(local: boolean): void {
  localOnly = local;
}

/** Which hub the commands drive: the configured remote one, unless `--local`. */
function hubOpts(): { preferLocal: boolean } {
  return { preferLocal: localOnly };
}

/**
 * Whether the accounts are a REMOTE hub's (not this PC's store): a remote hub
 * is configured, `--local` was not given, and the hub is not exposed from
 * this very machine (whose store it is).
 */
async function onRemoteHub(): Promise<boolean> {
  if (localOnly) return false;
  const { resolveHubTarget } = await import('./hub.js');
  const t = await resolveHubTarget(undefined);
  return t.mode === 'remote' && t.onThisMachine !== true;
}

/**
 * This PC's logins and keys into the remote hub (after a sign-in here), one
 * line per change. A no-op without a remote hub.
 */
async function pushToRemoteHub(
  agent: string,
): Promise<import('../control-plane/hub-api-client.js').HubApiAccountImportResult[] | null> {
  const { resolveCustodyApiTarget } = await import('./control-plane.js');
  const target = await resolveCustodyApiTarget(undefined, { quiet: true, remoteOnly: true });
  if (!target?.apiKey) return null;
  const { collectAccountImportItems, importAccountsToHub, describeImportResult } =
    await import('../control-plane/credential-import.js');
  const results = await importAccountsToHub(
    { url: target.url, apiKey: target.apiKey },
    await collectAccountImportItems({ only: agent }),
  );
  if (!results) {
    // An older hub: the custody push the login flow already ran is all it takes.
    return null;
  }
  for (const r of results) {
    const line = describeImportResult(r);
    if (line) log.info(`hub: ${line}`);
  }
  return results;
}

export function fail(err: unknown): never {
  log.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

function interactive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** The agent's canonical id, or a message (an unknown name). */
function agentId(name: string): string {
  return resolveAgentSpec(name).id;
}

/**
 * The hub's list, or undefined when the hub could not answer (already
 * reported). `project` marks this folder's defaults too.
 */
/** The list; a config the hub can't read is a warning (no default marks then). */
async function loadList(project?: string): Promise<HubApiAccountList | undefined> {
  const remote = await onRemoteHub();
  // A remote hub has no folder of this PC: its defaults are its own global
  // ones. What a create from here sends is THIS PC's config, so show that.
  const list = await withHubClient(hubOpts(), (client) =>
    client.listAccounts(project && !remote ? { project } : {}),
  );
  if (list && remote) return withLocalDefaults(list, project);
  if (list?.defaultsError) log.warn(`${list.defaultsError}; defaults are not shown`);
  if (list?.storeError) log.warn(`${list.storeError}. Only the default logins are listed.`);
  return list;
}

/** The list with `defaults` and each account's `default` from this PC's config. */
async function withLocalDefaults(
  list: HubApiAccountList,
  project: string | undefined,
): Promise<HubApiAccountList> {
  let cfg: Awaited<ReturnType<typeof loadEffectiveConfig>>;
  try {
    cfg = await loadEffectiveConfig(project ?? homedir());
  } catch (err) {
    const defaultsError = `cannot read the config: ${err instanceof Error ? err.message : String(err)}`;
    log.warn(`${defaultsError}; defaults are not shown`);
    const { defaults: _drop, ...rest } = list;
    void _drop;
    return { ...rest, defaultsError };
  }
  const layers = project
    ? cfg.layers
    : { ...cfg.layers, project: { ...cfg.layers.project, values: {} } };
  const defaults = accountDefaults(
    list.agents.map((a) => a.id),
    { layers },
  );
  return {
    ...list,
    defaults,
    accounts: list.accounts.map((a) => {
      const d = defaults[a.agent];
      const isDefault = {
        ...((d?.global ?? 'default') === a.id && d ? { global: true } : {}),
        ...(d?.project === a.id ? { project: true } : {}),
      };
      const { default: _old, ...rest } = a;
      void _old;
      return Object.keys(isDefault).length > 0 ? { ...rest, default: isDefault } : rest;
    }),
  };
}

// ---- list ------------------------------------------------------------------

export async function listCommand(opts: { json?: boolean }): Promise<void> {
  const list = await loadList(process.cwd());
  if (!list) return;
  if (opts.json) {
    process.stdout.write(
      JSON.stringify(
        {
          accounts: list.accounts,
          ...(list.defaults ? { defaults: list.defaults } : { defaultsError: list.defaultsError }),
          ...(list.storeError ? { storeError: list.storeError } : {}),
        },
        null,
        2,
      ) + '\n',
    );
    return;
  }
  if (list.accounts.length === 0) {
    log.info(
      'No accounts yet. Sign in with `agentbox <agent> login`, or add a named one with `agentbox credentials add <agent> <name>`.',
    );
    return;
  }
  process.stdout.write(renderAccountsTable(list.accounts) + '\n');
}

// ---- add -------------------------------------------------------------------

export interface AddOpts {
  replace?: boolean;
  login?: boolean;
  setupToken?: boolean;
  apiKey?: boolean;
  headless?: boolean;
  code?: string;
  /** Sign the login in with the agent's own browser login (codex), not a device code. */
  browser?: boolean;
}

/**
 * What `--browser` conflicts with, or null (pure). The browser login is a
 * login, signed in here and finished in one go: not a pasted kind, not
 * claude's headless print-URL / `--code` pair, and not a re-push.
 */
export function browserFlagProblem(o: {
  setupToken?: boolean;
  apiKey?: boolean;
  headless?: boolean;
  code?: string;
  skipSignIn?: boolean;
  replace?: boolean;
}): string | null {
  if (o.setupToken || o.apiKey || o.replace) {
    return '--browser signs a login in; it does not go with --setup-token, --api-key or --replace';
  }
  if (o.headless || o.code !== undefined) {
    return '--browser finishes the sign-in in this run; it does not go with --headless or --code';
  }
  if (o.skipSignIn)
    return '--browser is a sign-in; --skip-sign-in pushes the stored login without one';
  return null;
}

/** Refuse `--browser` for an agent without a browser login, before any work. */
function requireBrowserLogin(agent: string): void {
  const spec = agentLoginSpec(agent);
  if (!spec) throw new Error(`${agent} has no login`);
  const problem = browserLoginProblem(spec, {});
  if (problem) throw new Error(problem);
}

function kindOf(opts: AddOpts): Kind | undefined {
  const picked = [
    opts.login || opts.browser ? 'login' : null,
    opts.setupToken ? 'setup-token' : null,
    opts.apiKey ? 'api-key' : null,
  ].filter((k): k is Kind => k !== null);
  if (picked.length > 1) throw new Error('pick one of --login, --setup-token, --api-key');
  return picked[0];
}

/**
 * What `add` stored, by its stored id. On a hub with users a name another
 * person holds is stored suffixed (`work_2`), and the asked-for name still
 * finds it for its owner.
 */
export function savedAsLine(noun: string, agent: string, asked: string, stored: string): string {
  return stored === asked
    ? `saved the ${noun} as ${accountRefText(agent, stored)}`
    : `saved the ${noun} as ${accountRefText(agent, stored)} (${accountRefText(agent, asked)} is taken on this hub; \`--account ${asked}\` still finds yours)`;
}

/**
 * What a replaced token reached (pure): the hub rewrote the agent env of each
 * running box on the account, so its agent takes the token at its next start.
 * An older hub rewrites nothing: then only a restart of the box does it.
 */
export function replacedTokenLines(
  agent: string,
  stored: { id: string; boxes: readonly string[]; applied?: { output: readonly string[] } },
): string[] {
  if (stored.applied) return [...stored.applied.output];
  if (stored.boxes.length === 0) return [];
  return [
    `${stored.boxes.join(', ')} still hold${stored.boxes.length === 1 ? 's' : ''} the old token: this hub predates rewriting it in place, so stop and start ${stored.boxes.length === 1 ? 'the box' : 'each box'} (\`agentbox stop <box>\`, then \`agentbox ${agent} start <box>\`)`,
  ];
}

/** Store a pasted kind through the hub. Returns false when nothing was stored. */
async function addPasted(
  agent: string,
  id: string,
  kind: Exclude<Kind, 'login'>,
  replace = false,
): Promise<boolean> {
  const noun = PASTED_KIND_NOUN[kind];
  const token = await readPastedSecret(replace ? `new ${noun}` : noun);
  if (token === null) return false;
  if (!token) throw new Error(`no ${noun} given`);
  // Before the hub: an older hub stores any shape, and the switch refuses it later.
  const shape = accountTokenProblem(resolveAgentSpec(agent), kind, token);
  if (shape) throw new Error(`${shape}; paste the whole ${noun}`);
  const stored = await withHubClient(hubOpts(), (client) =>
    client.addPastedAccount({
      agent,
      id,
      kind,
      token,
      ...(replace ? { replace: true } : {}),
    }),
  );
  if (!stored) return false;
  if (!replace) {
    log.success(savedAsLine(noun, agent, id, stored.id));
  } else {
    log.success(`replaced the ${noun} of ${accountRefText(agent, stored.id)}`);
    for (const line of replacedTokenLines(agent, stored)) log.info(line);
  }
  return true;
}

/** Sign a login in on this machine (the agent's own flow) as a named account. */
async function addLogin(
  agent: string,
  id: string,
  opts: Pick<AddOpts, 'headless' | 'code' | 'browser'>,
): Promise<void> {
  const spec = agentLoginSpec(agent);
  if (!spec) throw new Error(`${agent} has no login`);
  await runAgentLogin(spec, [], {
    account: { id },
    ...(opts.browser ? { browser: true } : {}),
    extra: loginExtra(opts),
  });
  // The browser login finishes in this run, terminal or not.
  if (opts.browser || opts.code !== undefined || (!opts.headless && process.stdin.isTTY)) {
    if (await onRemoteHub()) await pushToRemoteHub(agent);
  }
}

function loginExtra(opts: Pick<AddOpts, 'headless' | 'code'>): Record<string, unknown> {
  return {
    ...(opts.headless ? { headless: true } : {}),
    ...(opts.code !== undefined ? { code: opts.code } : {}),
  };
}

/**
 * The stored name for a typed one: an existing account's name as is (older
 * ones may hold '-'), a new one normalized ("Work Max" -> work_max). Throws a
 * message for a name that can't be one.
 */
export function accountNameFor(typed: string, existing: readonly string[]): string {
  const raw = typed.trim();
  if (existing.includes(raw) && accountIdProblem(raw) === null) return raw;
  const n = normalizeAccountName(raw);
  if (n.problem !== undefined) throw new Error(n.problem);
  return n.name;
}

/**
 * `default` is the agent's own login file, so a pasted token cannot live
 * there: it goes under a name, which can then be made the default.
 */
export function defaultPastedMessage(agent: string, flag: '--setup-token' | '--api-key'): string {
  return (
    `the default account is ${agent}'s own login, so a ${flag === '--api-key' ? 'API key' : 'setup token'} needs a name: ` +
    `\`agentbox credentials add ${agent} <name> ${flag}\`, then make it the default for new boxes with ` +
    `\`agentbox credentials use ${agent} <name> --global\``
  );
}

export async function addCommand(
  agentArg: string,
  accountArg: string | undefined,
  opts: AddOpts,
): Promise<void> {
  const { agent: name, id: typed } = parseAccountRef(agentArg, accountArg);
  const agent = agentId(name);
  if (opts.browser) {
    const problem = browserFlagProblem(opts);
    if (problem) throw new Error(problem);
    requireBrowserLogin(agent);
  }
  // The list decides whether the name is an existing one (kept as is) or a new
  // one (normalized); without it a '-' name would silently become another
  // account, so stop (the hub failure is already reported).
  const list = await loadList();
  if (!list) {
    process.exitCode ||= 1;
    return;
  }
  const known = list.accounts.filter((a) => a.agent === agent);
  const id = accountNameFor(
    typed,
    known.map((a) => a.id),
  );
  if (isDefaultAccount(id)) {
    const pasted = opts.setupToken ? '--setup-token' : opts.apiKey ? '--api-key' : undefined;
    throw new Error(
      pasted
        ? defaultPastedMessage(agent, pasted)
        : `the default account is the agent's own login: \`agentbox ${agent} login\` signs it in`,
    );
  }
  if (id !== typed.trim()) {
    // Off a terminal stdout is for results a script reads; the notice goes to stderr.
    if (interactive()) log.info(`name: ${accountRefText(agent, id)}`);
    else process.stderr.write(`name: ${accountRefText(agent, id)}\n`);
  }
  let kind = kindOf(opts);
  if (!kind) {
    if (!interactive()) throw new Error('pick a kind: --login, --setup-token or --api-key');
    const kinds = list.agents.find((a) => a.id === agent)?.kinds ?? [];
    if (kinds.length === 0) throw new Error(`${agent} cannot hold named accounts`);
    const picked = await select({
      message: `What kind of ${agent} account?`,
      options: kinds.map((k) => ({ value: k, label: KIND_TEXT[k] })),
    });
    if (isCancel(picked)) return;
    kind = picked;
  }
  if (kind === 'login') {
    if (opts.replace) throw new Error('--replace is for a setup token or API key; renew a login');
    // Signing an existing login in again here would skip the push to its boxes.
    const existing = known.find((a) => a.id === id);
    if (existing) {
      throw new Error(
        existing.kind === 'login'
          ? `${accountRefText(agent, id)} already exists; sign it in again with \`agentbox credentials renew ${agent} ${id}${opts.browser ? ' --browser' : ''}\``
          : `${accountRefText(agent, id)} already exists as a ${KIND_TEXT[existing.kind]}; remove it first`,
      );
    }
    await addLogin(agent, id, opts);
  } else if (!(await addPasted(agent, id, kind, opts.replace === true))) {
    process.exitCode = 1;
  }
}

// ---- renew -----------------------------------------------------------------

export interface RenewOpts {
  skipSignIn?: boolean;
  /** `--box`: push only to these boxes (their ids or names). */
  box?: string[];
  headless?: boolean;
  code?: string;
  /** Sign the login in again with the agent's own browser login (codex). */
  browser?: boolean;
}

/**
 * Sign a login in again, then fan it out to every box on the account (the
 * relay's `credentials propagate`, run by the hub). A box signed out by another
 * box's refresh ("Login expired · Please run /login") works again after it.
 */
export async function renewCommand(
  agentArg: string,
  accountArg: string | undefined,
  opts: RenewOpts,
): Promise<void> {
  const { agent: name, id } = parseAccountRef(agentArg, accountArg);
  const agent = agentId(name);
  if (opts.browser) {
    const problem = browserFlagProblem(opts);
    if (problem) throw new Error(problem);
    requireBrowserLogin(agent);
  }
  const list = await loadList();
  if (!list) return;
  // On a hub with accounts, a person's `default` is their own default login,
  // listed under its row id.
  const account =
    list.accounts.find((a) => a.agent === agent && a.id === id) ??
    (isDefaultAccount(id)
      ? list.accounts.find((a) => a.agent === agent && a.personalDefault)
      : undefined);
  if (!account) {
    throw new Error(`no account ${accountRefText(agent, id)} (see \`agentbox credentials\`)`);
  }
  // `default` stays `default`: the hub reads it as the caller's own default
  // login (the first owner's `default`, anyone else's own row), which an admin's
  // list cannot tell apart here.
  const hubId = isDefaultAccount(id) ? id : account.id;
  if (account.kind !== 'login' && opts.browser) {
    throw new Error(
      `${accountRefText(agent, id)} is a ${KIND_TEXT[account.kind]}, not a login; renew it without --browser to paste a new one`,
    );
  }
  if (account.kind !== 'login') {
    // A pasted kind is renewed by pasting its new token over it (the hub
    // rewrites it into every running box on it); `--box` then restarts those
    // boxes' agents on it, and `--skip-sign-in` re-applies the stored token.
    // `--box` first: a typo must fail before the token is replaced.
    const boxes = opts.box?.length ? await boxRefsOf(opts.box) : undefined;
    // The pasted token lands on the configured hub; this machine's hub holds
    // its own copy, which only `--local` replaces.
    const here = (await onRemoteHub()) ? boxes?.filter((b) => b.local) : undefined;
    if (here?.length) {
      throw new Error(
        `${here.map((b) => b.ref).join(', ')} ${here.length === 1 ? 'runs' : 'run'} on this computer's hub, which keeps its own ${accountRefText(agent, id)}; renew it there with --local`,
      );
    }
    const boxIds = boxes?.map((b) => b.id);
    if (!opts.skipSignIn && !(await addPasted(agent, id, account.kind, true))) {
      process.exitCode = 1;
      return;
    }
    if (opts.skipSignIn || boxIds) {
      await fanOutLogin(agent, hubId, { ...hubOpts(), ...(boxIds ? { boxIds } : {}) });
    }
    return;
  }
  const remote = await onRemoteHub();
  // On a remote hub the sign-in still happens here, under THIS PC's name for
  // the account (the hub may know it by another: a suffixed id, or default).
  const { tryGetMachineId } = await import('@agentbox/config');
  const mine = tryGetMachineId();
  const localId = remote ? (account.importedFrom?.find((f) => f.machine === mine)?.id ?? id) : id;
  if (!opts.skipSignIn) {
    const spec = agentLoginSpec(agent);
    if (!spec) throw new Error(`${agent} has no login`);
    // A login protocol of its own (claude) without a terminal or with
    // --headless only PRINTS the URL; the sign-in finishes with --code. Fanning
    // out now would push the old, dead login.
    const startsOnly =
      Boolean(spec.runtime.loginCommand?.run) &&
      opts.code === undefined &&
      (opts.headless === true || !process.stdin.isTTY);
    await runAgentLogin(spec, [], {
      ...(isDefaultAccount(localId) ? {} : { account: { id: localId } }),
      ...(opts.browser ? { browser: true } : {}),
      // Finishing through `renew` again is what pushes the new login out.
      extra: {
        ...loginExtra(opts),
        finishCommand: `agentbox credentials renew ${agent} ${id} --code <CODE>`,
      },
    });
    if (startsOnly) return;
  }
  // The new login into the hub (newer, so it wins), then the hub fans it out.
  if (remote) {
    const results = await pushToRemoteHub(agent);
    const mine = results?.find((r) => r.agent === agent && r.id === localId);
    if (mine?.hubId && mine.hubId !== hubId && !isDefaultAccount(hubId)) {
      // The sign-in was another subscription: it went to the hub on its own,
      // and fanning out `id` would push its old login, not a renewed one.
      throw new Error(
        `this sign-in is another subscription than ${accountRefText(agent, id)}; the hub filed it as ${accountRefText(agent, mine.hubId)}, so ${accountRefText(agent, id)} was not renewed. Sign in to ${accountRefText(agent, id)}'s account, or renew it from the computer it came from.`,
      );
    }
    if (mine && (mine.action === 'refused' || mine.action === 'removed')) {
      throw new Error(`the hub did not take the new login: ${mine.reason}`);
    }
  }
  // Beside a control box, this machine's boxes are renewed through its own hub,
  // under this PC's name for the account (decision 7 of the local-hub plan).
  await fanOutLoginTo(
    agent,
    renewTargets({
      remote,
      preferLocal: localOnly,
      hubId,
      localId,
      localBoxes: remote && !opts.box?.length ? await localBoxesOnAccount(agent, localId) : 0,
      ...(opts.box?.length ? { boxes: await boxRefsOf(opts.box) } : {}),
    }),
  );
}

/**
 * `--box` values (ids, names or unique prefixes) as box ids, each with whether
 * this machine's hub owns it: from every hub `ls` reads, or with `--local` from
 * this machine's hub alone.
 */
async function boxRefsOf(
  refs: readonly string[],
): Promise<{ ref: string; id: string; local: boolean }[]> {
  let boxes: { id: string; name?: string; local: boolean }[];
  if (localOnly) {
    const { withHubClient } = await import('../control-plane/with-hub.js');
    const listed = (await withHubClient(hubOpts(), (c) => c.listBoxes())) ?? [];
    boxes = listed.map((b) => ({ id: b.id, ...(b.name ? { name: b.name } : {}), local: true }));
  } else {
    const { fetchBoxListing } = await import('../control-plane/hub-list.js');
    const listing = await fetchBoxListing({ live: true });
    boxes = listing.boxes.map((b) => ({
      id: b.id,
      ...(b.name ? { name: b.name } : {}),
      local: b.hub.name === 'local',
    }));
  }
  return refs.map((ref) => {
    const hits = boxes.filter(
      (b) => b.id === ref || b.name === ref || (ref.length >= 4 && b.id.startsWith(ref)),
    );
    if (hits.length !== 1) {
      throw new Error(
        hits.length === 0
          ? `no box ${ref}`
          : `${ref} matches ${String(hits.length)} boxes; use its id`,
      );
    }
    return { ref, id: hits[0]!.id, local: hits[0]!.local };
  });
}

// ---- rm / label / switch ----------------------------------------------------

export async function removeCommand(
  agentArg: string,
  accountArg: string | undefined,
  opts: { yes?: boolean },
): Promise<void> {
  const { agent: name, id } = parseAccountRef(agentArg, accountArg);
  const agent = agentId(name);
  if (isDefaultAccount(id)) {
    throw new Error(
      `the default account is the agent's own login; sign in again with \`agentbox ${agent} login\` to replace it`,
    );
  }
  // Fail before the prompt on a typo or an account in use. Decided OUTSIDE the
  // hub callback, whose errors read as "can't reach the hub".
  const list = await loadList();
  if (!list) return;
  const found = list.accounts.find((a) => a.agent === agent && a.id === id);
  if (!found) {
    throw new Error(`no account ${accountRefText(agent, id)} (see \`agentbox credentials\`)`);
  }
  if (found.boxes.length > 0) {
    const boxes = found.boxes;
    throw new Error(
      `${accountRefText(agent, id)} is still used by ${boxes.join(', ')}; destroy ${boxes.length === 1 ? 'that box' : 'those boxes'} or move ${boxes.length === 1 ? 'it' : 'them'} to another account first`,
    );
  }
  if (!opts.yes) {
    if (!process.stdin.isTTY) throw new Error('refusing to remove without a terminal; pass --yes');
    const ok = await confirm({
      message: `Remove ${accountRefText(agent, id)} and its stored login?`,
      initialValue: false,
    });
    if (isCancel(ok) || !ok) {
      log.info('kept');
      return;
    }
  }
  // The hub refuses while a box still records the account, and removes the
  // account's docker volume with it.
  await withHubClient(hubOpts(), async (client) => {
    const r = await client.removeAccount(agent, id);
    log.success(
      r.volumeRemoved
        ? `removed ${accountRefText(agent, id)} and its volume ${accountConfigVolume(resolveAgentSpec(agent).dockerVolume, id)}`
        : `removed ${accountRefText(agent, id)}`,
    );
    if (r.volumeError) log.warn(r.volumeError);
    if (r.defaultsError) log.warn(r.defaultsError);
    if (r.defaultsCleared?.length) {
      log.info(
        `new ${agent} boxes there now use ${accountRefText(agent, 'default')}: ${r.defaultsCleared.map((d) => (d === 'global' ? 'the global setting' : d)).join(', ')}`,
      );
    }
  });
}

export async function switchCommand(
  box: string,
  agentArg: string,
  accountArg?: string,
): Promise<void> {
  const { agent: name, id } = parseAccountRef(agentArg, accountArg);
  const agent = agentId(name);
  // A box the remote hub does not know is this PC's own (a docker box): its
  // switch goes to the local hub, which holds this PC's accounts.
  const remote = await onRemoteHub();
  let local = !remote;
  if (remote) {
    const { resolveHubApiClient } = await import('./control-plane.js');
    const client = await resolveHubApiClient(undefined, { quiet: true });
    if (client && (await client.resolveBox(box)).length === 0) local = true;
  }
  await withHubClient({ preferLocal: local }, async (client) => {
    const r = await client.switchBoxAccount(box, { agent, account: id });
    const how = r.restarted ? ' (agent restarted)' : r.how === 'file' ? ' (no restart)' : '';
    log.success(`${r.agent} in ${box} moved from '${r.from}' to '${r.to}'${how}`);
    if (!r.restarted && r.how !== 'file') {
      log.info('the box is not running: the account applies at its next start');
    }
  });
}

// ---- use -------------------------------------------------------------------

export interface UseOpts {
  global?: boolean;
  clear?: boolean;
  json?: boolean;
}

/**
 * `credentials use`: no argument shows what a new box here gets per agent and
 * where it comes from; `use claude work` sets this project's account
 * (`--global`: every project's); `use claude --clear` drops the setting.
 */
export async function useCommand(
  agentArg: string | undefined,
  accountArg: string | undefined,
  opts: UseOpts,
): Promise<void> {
  const project = process.cwd();
  if (!agentArg) {
    if (opts.clear)
      throw new Error('name the agent to clear, e.g. `credentials use claude --clear`');
    const list = await loadList(project);
    if (!list) return;
    if (!list.defaults) {
      process.exitCode = 1;
      return;
    }
    const defaults = list.defaults;
    if (opts.json) {
      process.stdout.write(JSON.stringify({ defaults }, null, 2) + '\n');
      return;
    }
    process.stdout.write(renderDefaultsTable(defaults) + '\n');
    return;
  }
  const scope = opts.global ? 'global' : 'project';
  let agent: string;
  let account: string | null;
  if (opts.clear) {
    if (agentArg.includes('/') || accountArg !== undefined)
      throw new Error('--clear takes the agent alone, e.g. `use claude --clear`');
    agent = agentId(agentArg);
    account = null;
  } else {
    const parsed = parseAccountRef(agentArg, accountArg);
    agent = agentId(parsed.agent);
    account = parsed.id;
  }
  await setDefault(agent, account, scope, project);
}

/** Whether the listing is a hub with users': there every account names its owner. */
export function hubHasUsers(list: Pick<HubApiAccountList, 'accounts'>): boolean {
  return list.accounts.some((a) => a.owner !== undefined);
}

async function setDefault(
  agent: string,
  account: string | null,
  scope: 'global' | 'project',
  project: string,
): Promise<void> {
  if (await onRemoteHub()) {
    // This PC's own config, because it is what a create from here sends; the
    // name is checked against the hub's list, which resolves it.
    const key = `${agent}.account`;
    const cwd = scope === 'project' ? project : homedir();
    // A named account is checked against the hub's list before anything is
    // written; `default` and a clear touch only this PC's config first.
    const named = account !== null && !isDefaultAccount(account);
    let list = named ? await loadList() : undefined;
    if (named && !list) return;
    let hubAccount: string | null = account;
    if (account === null) {
      await unsetConfigValue(scope, key, cwd);
    } else {
      if (named && list) {
        const { tryGetMachineId } = await import('@agentbox/config');
        const me = tryGetMachineId();
        // This PC's own name first, as the hub resolves it at create time.
        const mapped = list.accounts.find(
          (a) =>
            a.agent === agent &&
            (a.importedFrom ?? []).some((f) => f.machine === me && f.id === account),
        );
        if (!mapped && !list.accounts.some((a) => a.agent === agent && a.id === account)) {
          throw new Error(
            `no ${accountRefText(agent, account)} on the hub (see \`agentbox credentials\`)`,
          );
        }
        if (mapped && mapped.id !== account) {
          log.info(
            `the hub holds this PC's ${accountRefText(agent, account)} as ${accountRefText(agent, mapped.id)}`,
          );
        }
        hubAccount = mapped?.id ?? account;
      }
      await setConfigValue(scope, key, account, cwd);
    }
    const where = scope === 'global' ? 'every project' : 'this project';
    log.success(
      account === null
        ? `cleared the ${scope} ${agent} account on this PC`
        : `new ${agent} boxes from this PC in ${where} use ${accountRefText(agent, account)}`,
    );
    // On a hub with users `--global` is also the person's own default there
    // (PUT /accounts/default is per person), which the web UI, the tray and
    // other PCs create with. A hub with users names every account's owner.
    if (scope === 'global' && !list) {
      list = await loadList();
      if (!list) {
        log.warn(`the hub could not be reached, so your ${agent} default there is unchanged`);
        return;
      }
    }
    if (scope === 'global' && list && hubHasUsers(list)) {
      await withHubClient(hubOpts(), async (client) => {
        await client.setAccountDefault({ agent, account: hubAccount, scope: 'global' });
        log.success(
          hubAccount === null || isDefaultAccount(hubAccount)
            ? `your ${agent} default on the hub is your own login again`
            : `your ${agent} default on the hub is ${accountRefText(agent, hubAccount)} (boxes from the web UI, the tray and your other computers)`,
        );
      });
    }
    return;
  }
  await withHubClient(hubOpts(), async (client) => {
    const defaults = await client.setAccountDefault({
      agent,
      account,
      scope,
      ...(scope === 'project' ? { project } : {}),
    });
    const d = defaults[agent];
    const where = scope === 'global' ? 'every project' : 'this project';
    log.success(
      account === null
        ? `cleared the ${scope} ${agent} account; new boxes here use ${accountRefText(agent, d?.account ?? 'default')}`
        : `new ${agent} boxes in ${where} use ${accountRefText(agent, account)}`,
    );
    if (scope === 'global' && d?.source === 'project') {
      log.info(`this project keeps its own setting (${accountRefText(agent, d.account)})`);
    }
  });
}

// ---- the TUI ---------------------------------------------------------------

function detailNote(a: HubApiAccount): string {
  return [
    `kind      ${KIND_TEXT[a.kind]}`,
    `identity  ${identityText(a) || '-'}`,
    `status    ${statusText(a)}`,
    `limits    ${limitsText(a) || '-'}`,
    `boxes     ${a.boxes.join(', ') || '-'}`,
  ].join('\n');
}

const KIND_NAME: Record<Kind, string> = {
  login: 'work',
  'setup-token': 'setup_token',
  'api-key': 'api_key',
};

/** The name a new account of `kind` is offered: the kind's, made free. */
export function suggestName(kind: Kind, taken: readonly string[]): string {
  const base = KIND_NAME[kind];
  if (!taken.includes(base)) return base;
  for (let i = 2; ; i++) {
    if (!taken.includes(`${base}_${String(i)}`)) return `${base}_${String(i)}`;
  }
}

/**
 * How to sign a login in, for an agent that has a browser login too (codex):
 * its device code (the default) or its browser login. `{}` for every other
 * agent; null when cancelled.
 */
async function tuiLoginMethod(agent: string): Promise<{ browser?: true } | null> {
  if (agentLoginSpec(agent)?.runtime.browserLogin !== true) return {};
  const method = await select({
    message: 'Sign in how?',
    options: [
      {
        value: 'device',
        label: 'Device code',
        hint: 'a link and a one-time code; works from anywhere',
      },
      {
        value: 'browser',
        label: 'Browser on this computer',
        hint: 'for an account with device-code sign-in turned off',
      },
    ],
  });
  if (isCancel(method)) return null;
  return method === 'browser' ? { browser: true } : {};
}

async function tuiAdd(list: HubApiAccountList): Promise<void> {
  const agents = list.agents.filter((a) => a.kinds.length > 0);
  if (agents.length === 0) {
    log.info('No agent here can hold named accounts.');
    return;
  }
  const agent = await select({
    message: 'Which agent?',
    options: agents.map((a) => ({ value: a.id, label: a.id })),
  });
  if (isCancel(agent)) return;
  const kinds = agents.find((a) => a.id === agent)!.kinds;
  const kind = await select({
    message: 'What kind?',
    options: kinds.map((k) => ({
      value: k,
      label: KIND_TEXT[k],
      hint:
        k === 'login'
          ? 'sign in with the browser; boxes on it share one refreshing login'
          : k === 'setup-token'
            ? 'never refreshes, so several boxes can use it at once'
            : 'billed per token',
    })),
  });
  if (isCancel(kind)) return;
  const taken = list.accounts.filter((a) => a.agent === agent).map((a) => a.id);
  const typed = await text({
    message: 'Name (letters, digits and spaces; saved lowercase with _)',
    initialValue: suggestName(kind, taken),
    validate: (v) => {
      const n = normalizeAccountName(v ?? '');
      if (n.problem !== undefined) return n.problem;
      if (isDefaultAccount(n.name)) return "default is the agent's own login";
      if (taken.includes(n.name)) return `${accountRefText(agent, n.name)} already exists`;
      return undefined;
    },
  });
  if (isCancel(typed)) return;
  const id = normalizeAccountName(typed).name!;
  log.step(`Name: ${accountRefText(agent, id)}`);
  if (kind === 'login') {
    const method = await tuiLoginMethod(agent);
    if (method === null) return;
    await addLogin(agent, id, method);
  } else await addPasted(agent, id, kind);
}

async function tuiMoveBox(client: HubApiClient, a: HubApiAccount): Promise<void> {
  const boxes = (await client.listBoxes()).filter((b) => {
    const agents = b.agents ?? (b.lastAgent ? [b.lastAgent] : []);
    return agents.includes(a.agent) && (b.accounts?.[a.agent] ?? 'default') !== a.id;
  });
  if (boxes.length === 0) {
    log.info(`No ${a.agent} box runs on another account.`);
    return;
  }
  const box = await select({
    message: `Move which box to ${accountRefText(a.agent, a.id)}?`,
    options: boxes.map((b) => ({
      value: b.name ?? b.id,
      label: b.name ?? b.id,
      hint: `now on ${accountRefText(a.agent, b.accounts?.[a.agent] ?? 'default')}`,
    })),
  });
  if (isCancel(box)) return;
  await switchCommand(box, a.agent, a.id);
}

/** `canDefault`: the agent has an `<agent>.account` setting (opencode has none). */
async function tuiAccount(
  client: HubApiClient,
  a: HubApiAccount,
  canDefault: boolean,
): Promise<void> {
  note(detailNote(a), accountRefText(a.agent, a.id));
  const named = !isDefaultAccount(a.id);
  const options: Array<{ value: string; label: string; hint?: string }> = [];
  options.push(
    a.kind === 'login'
      ? { value: 'renew', label: 'Renew', hint: 'sign in again, then push the login to its boxes' }
      : { value: 'renew', label: 'Replace its token', hint: `paste a new ${KIND_TEXT[a.kind]}` },
  );
  if (canDefault && !a.default?.project) {
    options.push({ value: 'project', label: 'Use for this project' });
  }
  if (canDefault && !a.default?.global)
    options.push({ value: 'global', label: 'Use everywhere', hint: 'the global default' });
  if (canDefault) options.push({ value: 'move', label: 'Move a box to this account' });
  if (named) {
    options.push({
      value: 'rm',
      label: 'Remove',
      ...(a.boxes.length > 0 ? { hint: `used by ${a.boxes.join(', ')}` } : {}),
    });
  }
  options.push({ value: 'back', label: 'Back' });
  const ref = accountRefText(a.agent, a.id);
  const action = await select({ message: ref, options });
  if (isCancel(action) || action === 'back') return;
  try {
    switch (action) {
      case 'renew': {
        const method = a.kind === 'login' ? await tuiLoginMethod(a.agent) : {};
        if (method === null) return;
        await renewCommand(a.agent, a.id, method);
        return;
      }
      case 'project':
        await setDefault(a.agent, a.id, 'project', process.cwd());
        return;
      case 'global':
        await setDefault(a.agent, isDefaultAccount(a.id) ? null : a.id, 'global', process.cwd());
        return;
      case 'move':
        await tuiMoveBox(client, a);
        return;
      case 'rm':
        if (a.boxes.length > 0) {
          log.warn(`${ref} is used by ${a.boxes.join(', ')}; move or destroy those boxes first`);
          return;
        }
        await removeCommand(a.agent, a.id, {});
        return;
    }
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
  }
}

export async function runCredentialsTui(): Promise<void> {
  await withHubClient(hubOpts(), async (client) => {
    let cursorAt: string | undefined;
    try {
      for (;;) {
        const s = spinner();
        s.start('Reading subscriptions');
        const list = await client.listAccounts({ project: process.cwd() });
        s.stop('Subscriptions read');
        const expired = list.accounts.filter((a) => a.auth?.state === 'revoked').length;
        const accounts = sortAccounts(list.accounts);
        const now = Date.now();
        const picked = await tableSelect<string>({
          title: 'Subscriptions',
          subtitle: `${String(list.accounts.length)} account(s)${expired > 0 ? `, ${String(expired)} expired` : ''}`,
          actions: [
            { value: '+add', label: 'Add an account…' },
            { value: '+use', label: 'What do new boxes here use?' },
          ],
          headers: ACCOUNT_HEADERS,
          // NAME, STATUS, KIND, DEFAULT, BOXES, LIMITS, IDENTITY: what a narrow terminal keeps.
          priority: [0, 3, 1, 5, 6, 4, 2],
          rows: accounts.map((a) => ({
            value: `${a.agent}/${a.id}`,
            cells: accountCells(a, now),
            tones: [undefined, undefined, undefined, statusTone(a)],
          })),
          emptyText:
            'No accounts yet. Sign in with `agentbox <agent> login`, or add a named one above.',
          ...(cursorAt ? { cursorAt } : {}),
        });
        if (picked.kind === 'quit') {
          outro('done');
          return;
        }
        if (picked.kind === 'cancel') {
          cancel('Cancelled.');
          process.exitCode = 130;
          return;
        }
        cursorAt = picked.value;
        if (picked.value === '+add') {
          await tuiAdd(list).catch((err: unknown) =>
            log.error(err instanceof Error ? err.message : String(err)),
          );
          continue;
        }
        if (picked.value === '+use') {
          note(renderDefaultsTable(list.defaults ?? {}), 'New boxes in this project');
          continue;
        }
        const a = list.accounts.find((x) => `${x.agent}/${x.id}` === picked.value);
        if (a)
          await tuiAccount(
            client,
            a,
            list.agents.some((g) => g.id === a.agent),
          );
      }
    } catch (err) {
      cancel(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  });
}

export { interactive as credentialsInteractive };
