// Subscriptions by owner (multi-user): whose account a row is, who may act on
// it, each person's own default login, and the import of a person who is not
// the hub's first owner.
//
// The first owner keeps everything as it was: `default` is their login (the
// host backup), the global `<agent>.account` key is their choice, and their PC
// imports through the full importer. Every other person's default login is a
// hidden owned row (`personalDefault`), an ordinary named account to everything
// below the hub. A hub without users has no owners: nothing here applies.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  accountOwnedBy,
  findAccount,
  freeAccountId,
  isDefaultAccount,
  normalizeAccountName,
  personalDefaultId,
  personalDefaultOf,
  resolveOwnerAccount,
  type AccountsFile,
  type LlmAccount,
} from '@agentbox/core';
import {
  decodePastedSecret,
  findAgentSpec,
  readAccountSecret,
  readAccounts,
  resolveAgentSpec,
  shouldAcceptCredentialUpdate,
  STATE_DIR,
  upsertAccount,
  writeAccountSecret,
  type AccountStoreOptions,
} from '@agentbox/sandbox-core';
import type { MemberRole } from '../../../lib/permissions';
import { isRoleHigherOrEqual } from '../../../lib/permissions';
import type { RequestActor } from '../../../lib/request-actor';
import { authMode } from '../../../lib/auth-config';
import { firstOwnerId, userNames } from '../../(iam)/lib/people';
import { importItemProblem, type AccountImportItem, type ImportResult } from './account-import';

/** Who is asking, as far as account ownership goes. */
export interface AccountCaller {
  /** The person, or null (an operator key, or a hub without users). */
  userId: string | null;
  /** An admin or owner of the organization, or an operator key. */
  admin: boolean;
  /** The hub's first owner; null on a hub without users (nothing is owned). */
  firstOwner: string | null;
}

export async function accountCallerOf(ctx: {
  userId: string | null;
  role: MemberRole;
  actor: RequestActor;
}): Promise<AccountCaller> {
  const firstOwner = authMode() === 'password' ? await firstOwnerId() : null;
  const operator = ctx.actor.kind === 'api-key' || ctx.actor.kind === 'hub-token';
  return {
    userId: ctx.userId,
    admin: operator || isRoleHigherOrEqual(ctx.role, 'admin'),
    firstOwner,
  };
}

/** The caller acts as the first owner: a hub without users, an operator key, or the first owner. */
export function actsAsFirstOwner(c: AccountCaller): boolean {
  return !c.firstOwner || !c.userId || c.userId === c.firstOwner;
}

/** Whether `caller` may change account `row` (sign in, renew, remove): its owner, or an admin. */
export function mayActOn(c: AccountCaller, row: Pick<LlmAccount, 'ownerUserId'>): boolean {
  return c.admin || accountOwnedBy(row, c.userId ?? c.firstOwner, c.firstOwner);
}

/** Whether `caller` sees `row` in a listing: their own, or every row for an admin. */
export function sees(c: AccountCaller, row: Pick<LlmAccount, 'ownerUserId'>): boolean {
  return mayActOn(c, row);
}

/** The refusal for an account the caller may not change, or null. */
export async function accountActionProblem(
  c: AccountCaller,
  agent: string,
  id: string,
  store?: AccountStoreOptions,
): Promise<string | null> {
  if (!c.firstOwner) return null;
  const row =
    findAccount(await readAccounts(store), agent, id) ?? (isDefaultAccount(id) ? {} : null);
  if (!row) return null; // the backend answers not_found
  return mayActOn(c, row)
    ? null
    : `${agent} ${id} belongs to another person; only its owner or an admin can change it`;
}

/** The owner a NEW row gets: the caller, or (admins only) the person they name. */
export function ownerForNewRow(c: AccountCaller, requested?: unknown): string | undefined {
  if (!c.firstOwner) return undefined;
  if (typeof requested === 'string' && requested.length > 0 && c.admin) return requested;
  return c.userId ?? c.firstOwner;
}

/**
 * The id a new row of `owner` named `wanted` gets: `wanted` when free, the
 * owner's own row of that name when they have one, else a suffixed id
 * (`work_2`) that keeps `wanted` as its `name`.
 */
export function idForOwner(
  file: AccountsFile,
  agent: string,
  wanted: string,
  owner: string | undefined,
  firstOwner: string | null,
): { id: string; name?: string; existing?: LlmAccount } {
  const exact = findAccount(file, agent, wanted);
  if (!exact) return { id: wanted };
  if (!owner || accountOwnedBy(exact, owner, firstOwner)) return { id: wanted, existing: exact };
  const named = file.accounts.find(
    (a) => a.agent === agent && a.name === wanted && accountOwnedBy(a, owner, firstOwner),
  );
  if (named) return { id: named.id, name: wanted, existing: named };
  return { id: freeAccountId(file, agent, wanted), name: wanted };
}

/** Display names for the owners of `rows`, by user id. */
export async function ownerNamesOf(
  rows: readonly { ownerUserId?: string }[],
): Promise<Map<string, string>> {
  const ids = rows.map((r) => r.ownerUserId).filter((x): x is string => Boolean(x));
  return userNames(ids).catch(() => new Map<string, string>());
}

// -- a person's own default login -------------------------------------------

// One chain for the row checks and writes below: the store's own file lock is
// taken inside `upsertAccount` and is not reentrant, so the check-then-create
// is serialized here instead (the hub is the only writer of its store).
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

/**
 * `userId`'s personal default row for `agent`, created when missing (under the
 * accounts lock, so two pushes cannot create two).
 */
export async function ensurePersonalDefault(
  agent: string,
  userId: string,
  store?: AccountStoreOptions,
): Promise<LlmAccount> {
  const found = personalDefaultOf(await readAccounts(store), agent, userId);
  if (found) return found;
  const name = (await userNames([userId]).catch(() => new Map<string, string>())).get(userId);
  return serial(async () => {
    const file = await readAccounts(store);
    const again = personalDefaultOf(file, agent, userId);
    if (again) return again;
    const row: LlmAccount = {
      agent,
      id: personalDefaultId(file, agent, name ?? 'user'),
      kind: 'login',
      createdAt: new Date().toISOString(),
      ownerUserId: userId,
      personalDefault: true,
    };
    return upsertAccount(row, store);
  });
}

/**
 * Store `secret` as `userId`'s default login for `agent`, newest-wins against
 * the stored copy. Returns the row and the verdict.
 */
export async function storePersonalDefaultLogin(
  agent: string,
  userId: string,
  secret: string,
  store?: AccountStoreOptions,
): Promise<{ row: LlmAccount; accept: boolean; reason: string }> {
  const row = await ensurePersonalDefault(agent, userId, store);
  const existing = await readAccountSecret(agent, row.id, store);
  const v = shouldAcceptCredentialUpdate(agent, secret, existing);
  if (v.accept) await writeAccountSecret(agent, row.id, secret, store);
  return { row, ...v };
}

// -- which account a person's new boxes use ---------------------------------

const CHOICES_PATH = (): string => join(STATE_DIR, 'hub', 'account-defaults.json');

type Choices = Record<string, Record<string, string>>;

async function readChoices(path = CHOICES_PATH()): Promise<Choices> {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as Choices) : {};
  } catch {
    return {};
  }
}

/** `userId`'s chosen account per agent for new boxes (absent: their own default login). */
export async function personalChoices(
  userId: string,
  path = CHOICES_PATH(),
): Promise<Record<string, string>> {
  return (await readChoices(path))[userId] ?? {};
}

export async function setPersonalChoice(
  userId: string,
  agent: string,
  account: string | null,
  path = CHOICES_PATH(),
): Promise<Record<string, string>> {
  const all = await readChoices(path);
  const mine = { ...(all[userId] ?? {}) };
  if (account === null || isDefaultAccount(account)) delete mine[agent];
  else mine[agent] = account;
  all[userId] = mine;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp.${randomUUID()}`;
  await writeFile(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
  return mine;
}

/** Forget every choice of `userId` (their removal). Whether there were any. */
export async function forgetPersonalChoices(
  userId: string,
  path = CHOICES_PATH(),
): Promise<boolean> {
  const all = await readChoices(path);
  if (!(userId in all)) return false;
  delete all[userId];
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp.${randomUUID()}`;
  await writeFile(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
  return true;
}

// -- the import of a person who is not the first owner ----------------------

/**
 * A PC's logins and keys for `userId`: `default` goes to their own default
 * login, a named item to their row of that name (suffixed when another person
 * holds the id). Never merged into another person's account.
 */
export async function importForPerson(
  userId: string,
  items: readonly AccountImportItem[],
  firstOwner: string | null,
  store?: AccountStoreOptions,
): Promise<ImportResult[]> {
  const out: ImportResult[] = [];
  for (const raw of items) {
    // The importer's own checks (agent, id, kind, a real login or a
    // `{kind, token}` secret): a bad item is refused, never half-written.
    const problem = importItemProblem(raw);
    const item = raw;
    if (problem) {
      out.push({
        agent: String(item?.agent ?? ''),
        id: String(item?.id ?? ''),
        action: 'refused',
        reason: problem,
      });
      continue;
    }
    const spec = resolveAgentSpec(item.agent);
    if (isDefaultAccount(item.id)) {
      const r = await storePersonalDefaultLogin(spec.id, userId, item.secret, store);
      out.push({
        agent: spec.id,
        id: item.id,
        hubId: r.row.id,
        action: r.accept ? 'updated' : 'kept',
        reason: r.reason,
      });
      continue;
    }
    // An id the PC already holds may predate the name rules (inner `-`); a
    // new name is normalized like any other.
    const n = normalizeAccountName(item.id);
    const wanted = n.name ?? item.id;
    const placed = await serial(async () => {
      const file = await readAccounts(store);
      const t = idForOwner(file, spec.id, wanted, userId, firstOwner);
      if (t.existing && t.existing.kind !== item.kind) return { refused: t.existing.kind };
      if (!t.existing) {
        await upsertAccount(
          {
            agent: spec.id,
            id: t.id,
            kind: item.kind,
            createdAt: new Date().toISOString(),
            ownerUserId: userId,
            ...(t.name && t.name !== t.id ? { name: t.name } : {}),
            ...(item.identity ? { identity: item.identity } : {}),
          },
          store,
        );
      }
      return { id: t.id, created: !t.existing };
    });
    if ('refused' in placed) {
      out.push({
        agent: spec.id,
        id: item.id,
        action: 'refused',
        reason: `your ${spec.id} account '${wanted}' is a ${String(placed.refused)}`,
      });
      continue;
    }
    const existing = await readAccountSecret(spec.id, placed.id, store);
    const v = decodePastedSecret(item.secret)
      ? existing === item.secret
        ? { accept: false, reason: 'unchanged' }
        : { accept: true, reason: 'token changed' }
      : shouldAcceptCredentialUpdate(spec.id, item.secret, existing);
    if (v.accept) await writeAccountSecret(spec.id, placed.id, item.secret, store);
    out.push({
      agent: spec.id,
      id: item.id,
      hubId: placed.id,
      action: placed.created ? 'created' : v.accept ? 'updated' : 'kept',
      reason: v.reason,
    });
  }
  return out;
}

// -- the upgrade --------------------------------------------------------------

export const ACCOUNT_OWNERS_MARKER = 'account-owners-v1';

/**
 * Once per database, on a hub with users: every named account from before
 * owners becomes the first owner's. `default` needs no row change: it is the
 * first owner's login by definition. Returns how many rows were given an
 * owner, or null when it did not run (done before, or no owner yet).
 */
export async function backfillAccountOwners(deps: {
  firstOwner(): Promise<string | null>;
  marker: { done(): Promise<boolean>; mark(): Promise<void> };
  store?: AccountStoreOptions;
  log(line: string): void;
}): Promise<number | null> {
  if (await deps.marker.done()) return null;
  const owner = await deps.firstOwner();
  if (!owner) return null;
  const n = await serial(async () => {
    let count = 0;
    for (const row of (await readAccounts(deps.store)).accounts) {
      if (row.ownerUserId || isDefaultAccount(row.id)) continue;
      await upsertAccount({ ...row, ownerUserId: owner }, deps.store);
      count++;
    }
    return count;
  });
  await deps.marker.mark();
  deps.log(`accounts: ${String(n)} account(s) from before owners now belong to user ${owner}`);
  return n;
}

/**
 * The account `caller` means by `agent`/`id`: their own row of that id, else
 * their own row they asked to call that (`work` -> their `work_2`), else (an
 * admin) another person's row of that id. `default` from someone other than
 * the first owner is their own default login. `{ create }` when no such row
 * exists yet: the id a new row of theirs would get. `{ problem }` when the id
 * is another person's and the caller may not act on it.
 */
export function accountMeant(
  c: AccountCaller,
  file: AccountsFile,
  agent: string,
  id: string,
  /** A sign-in may create the caller's own row: another person's id then gets a suffix. */
  opts: { create?: boolean } = {},
):
  | { id: string; existing: true }
  | { id: string; create: true; name?: string }
  | { problem: string } {
  if (!c.firstOwner) return { id, existing: true };
  const owner = c.userId ?? c.firstOwner;
  if (isDefaultAccount(id) && !actsAsFirstOwner(c)) {
    const own = personalDefaultOf(file, agent, owner);
    return own
      ? { id: own.id, existing: true }
      : { problem: `you have no ${agent} login on this hub yet` };
  }
  const exact = findAccount(file, agent, id);
  if (exact && accountOwnedBy(exact, owner, c.firstOwner)) return { id, existing: true };
  const named = file.accounts.find(
    (a) => a.agent === agent && a.name === id && accountOwnedBy(a, owner, c.firstOwner),
  );
  if (named) return { id: named.id, existing: true };
  if (exact && opts.create && !c.admin) {
    const placed = idForOwner(file, agent, id, owner, c.firstOwner);
    return { id: placed.id, create: true, ...(placed.name ? { name: placed.name } : {}) };
  }
  if (exact) {
    return c.admin
      ? { id, existing: true }
      : {
          problem: `${agent} ${id} belongs to another person; only its owner or an admin can change it`,
        };
  }
  if (isDefaultAccount(id)) return { id, existing: true };
  const placed = idForOwner(file, agent, id, owner, c.firstOwner);
  return { id: placed.id, create: true, ...(placed.name ? { name: placed.name } : {}) };
}

// -- the accounts a box of a given owner runs on ------------------------------

/**
 * The accounts a hub-built box of `seedOwner.ownerUserId` runs on, when that
 * owner is not the hub's first owner (null otherwise: today's resolution
 * applies). Each agent gets the owner's own account: the one they named, else
 * their own choice, else their own default login. Never another person's, and
 * never the hub's default; an owner with no usable login fails the create,
 * naming them and the fix.
 */
export async function resolveOwnerWorkerAccounts(o: {
  agents: readonly string[];
  names: Readonly<Record<string, string>> | undefined;
  seedOwner: { ownerUserId?: string | null; firstOwner?: string | null };
  store?: AccountStoreOptions;
  /**
   * The hub starts the agent (a prompt, a web create). Without it (a cold
   * create the owner attaches to), or with model auth from an env key, a
   * missing login is not a refusal: the box runs on the owner's own default
   * login row, which a sign-in inside the box fills.
   */
  startsSession?: boolean;
  envAuth?: boolean;
}): Promise<Record<string, string> | null> {
  const first = o.seedOwner.firstOwner;
  const owner = first ? o.seedOwner.ownerUserId || first : null;
  if (owner === null || owner === first) return null;
  const file = await readAccounts(o.store);
  const choices = await personalChoices(owner);
  const ownerName = async () =>
    (await userNames([owner]).catch(() => new Map<string, string>())).get(owner) ?? owner;
  const out: Record<string, string> = {};
  for (const agent of o.agents) {
    const spec = findAgentSpec(agent);
    if (!spec?.credential) continue;
    const requested = o.names?.[agent];
    const r = resolveOwnerAccount({
      file,
      agent,
      ...(requested ? { requested } : {}),
      owner,
      firstOwner: o.seedOwner.firstOwner,
      ...(choices[agent] ? { choice: choices[agent] } : {}),
    });
    const name = await ownerName();
    const needsLogin = o.startsSession !== false && !o.envAuth;
    if ('problem' in r && !requested && !needsLogin) {
      out[agent] = (await ensurePersonalDefault(agent, owner, o.store)).id;
      continue;
    }
    if ('problem' in r) {
      throw new Error(
        `not creating the box: it belongs to ${name}, and ${requested ? `${name} has no ${agent} account '${requested}'` : `${name} has no ${agent} login on this hub`}. ` +
          `${name} can push one with \`agentbox hub credentials push\` from their computer, or add one with \`agentbox credentials add\`.`,
      );
    }
    if (needsLogin && (await readAccountSecret(agent, r.id, o.store)) === null) {
      throw new Error(
        `not creating the box: ${name}'s ${agent} account '${r.id}' has no login stored on this hub yet; ` +
          `push it with \`agentbox hub credentials push\` from ${name}'s computer.`,
      );
    }
    out[agent] = r.id;
  }
  return out;
}

/**
 * The first owner's create (today's resolution) on a hub with users: an
 * account it picked by id must be the first owner's own. Another person's
 * `work` becomes the first owner's own account of that name (their `work_2`),
 * else the create fails: a box never runs on someone else's subscription.
 */
export async function firstOwnersOwnAccounts(
  accounts: Record<string, string>,
  seedOwner: { ownerUserId?: string | null; firstOwner?: string | null },
  store?: AccountStoreOptions,
): Promise<Record<string, string>> {
  const first = seedOwner.firstOwner;
  if (!first) return accounts;
  const file = await readAccounts(store);
  const out: Record<string, string> = {};
  for (const [agent, id] of Object.entries(accounts)) {
    const row = findAccount(file, agent, id);
    if (!row || isDefaultAccount(id) || accountOwnedBy(row, first, first)) {
      out[agent] = id;
      continue;
    }
    const own = file.accounts.find(
      (a) => a.agent === agent && a.name === id && accountOwnedBy(a, first, first),
    );
    if (!own) {
      throw new Error(
        `not creating the box: ${agent} account '${id}' belongs to another person; a box runs on its owner's subscriptions`,
      );
    }
    out[agent] = own.id;
  }
  return out;
}
