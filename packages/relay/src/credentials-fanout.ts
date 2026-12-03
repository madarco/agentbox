/**
 * Host-side handler for the ctl credential watcher's `credentials-updated`
 * events (see `packages/ctl/src/credentials-watcher.ts`). Claude's OAuth
 * refresh rotates the refresh token, so the moment one box refreshes, every
 * other copy (host backup, other boxes) is dead — this accepts the freshest
 * blob into `~/.agentbox/<agent>-credentials.json` (newest-wins) and fans it
 * out to all other boxes by spawning the host CLI
 * (`agentbox credentials propagate`), the same decoupling as the relay's
 * checkpoint/cp handlers.
 *
 * The payload carries a secret: callers must never append these events to the
 * event ring buffer (mirrors how `box-status` skips the ring).
 *
 * Concurrency: per-agent debounce (bursts collapse to one fan-out) + a
 * per-agent promise chain (fan-outs never overlap; a fresh accept during an
 * in-flight run schedules one more). The spawned CLI always reads the
 * *current* backup, so collapsed runs lose nothing.
 */

import { execa } from 'execa';
import { chmod, mkdir } from 'node:fs/promises';
import { tryGetMachineId, withFileLock } from '@agentbox/config';
import { dirname } from 'node:path';
import {
  ALL_ORGANIZATIONS,
  type TenantFilter,
  accountCustodyPath,
  accountSecretPath,
  DEFAULT_ACCOUNT_ID,
  findAccount,
  isDefaultAccount,
  namedAccounts,
} from '@agentbox/core';
import {
  IDENTITY_MISMATCH,
  IDENTITY_UNVERIFIABLE,
  parseCredentialsUpdate,
  readCredentialBackup,
  resolveAgentSpec,
  shouldAcceptBoxCredentialUpdate,
  shouldAcceptCredentialUpdate,
  STATE_DIR,
  writeCredentialBackup,
  type CredentialAgentKind,
  readAccounts,
  withAccountsLock,
  readState,
} from '@agentbox/sandbox-core';

/**
 * `boxAccountFor`'s answer when the source box's account cannot be determined
 * (the registry is unreadable). Such an update cannot be routed, so it is
 * dropped — never written to the default login.
 */
export const UNVERIFIABLE_ACCOUNT = '(unverifiable: box registry unreadable)';

/** Mirrors `CREDENTIALS_UPDATED_EVENT` in @agentbox/ctl (like `box-status`). */
export const CREDENTIALS_UPDATED_EVENT = 'credentials-updated';

export interface CredentialsFanoutDeps {
  log: (msg: string) => void;
  /** Debounce before spawning the propagate CLI. Default 3000ms. */
  debounceMs?: number;
  /** Override the fan-out spawn (tests). Default: spawn the host CLI. */
  runPropagate?: (
    agent: CredentialAgentKind,
    sourceBoxId: string,
    account: string,
    registered?: Readonly<Record<string, string>>,
    extraArgs?: readonly string[],
  ) => Promise<void>;
  /**
   * Put `account`'s stored login back into box `boxId` (it shipped another
   * login's blob). Override for tests; default: `credentials propagate --box`.
   */
  runRepush?: (
    agent: CredentialAgentKind,
    boxId: string,
    account: string,
    registered?: Readonly<Record<string, string>>,
    extraArgs?: readonly string[],
  ) => Promise<void>;
  /**
   * On a hub with users: the propagate flags that keep a login to boxes whose
   * owner owns the account (`--account-owner`, `--first-owner`, `--box-owner`).
   */
  ownerArgs?: (agent: CredentialAgentKind, account: string) => Promise<string[]>;
  /**
   * The account each registered box runs `agent` on (box id -> account). The
   * fan-out routes a refresh by the registration, while the propagate run
   * reads `state.json`; a box the hub built may not name its account there.
   * The map is handed to the run, where it wins over the record both ways.
   */
  registeredAccounts?: (agent: CredentialAgentKind) => Promise<Record<string, string>>;
  /** Least time between two re-pushes to one box (default 60s), so a loop can't spin. */
  repushIntervalMs?: number;
  /**
   * When `agent` in box `boxId` last switched accounts (ms epoch) and the
   * account it left, or undefined. Override for tests; default: the box
   * record's `accountSwitches`.
   */
  lastSwitch?: (boxId: string, agent: CredentialAgentKind) => Promise<LastSwitch | undefined>;
  /** Override the DEFAULT account's backup path (tests; default: the registry's). */
  backupPathFor?: (agent: CredentialAgentKind) => string;
  /**
   * Override a NAMED account's backup path (tests; default: the account store's
   * `credentials/<agent>/<id>.json`).
   */
  accountBackupPathFor?: (agent: CredentialAgentKind, account: string) => string;
  /**
   * The kind of a named account in the store, or undefined when it has none
   * (tests; default: `~/.agentbox/accounts.json`). Only a `login` account takes
   * a login update.
   */
  accountKindFor?: (agent: CredentialAgentKind, account: string) => Promise<string | undefined>;
  /**
   * The control box's custody store, when this relay owns one. Present ⇒ an
   * accepted credential is mirrored into `agents/<id>/…` so the next hub create
   * seeds from a current copy rather than the last one a PC pushed.
   */
  custody?: CredentialCustodyWriter | null;
  /**
   * The account `agent` runs on in box `boxId` (from its record), or undefined
   * for `default`. Override for tests; default: `~/.agentbox/state.json`.
   */
  boxAccountFor?: (boxId: string, agent: CredentialAgentKind) => Promise<string | undefined>;
  /** Run under the accounts lock. Override for tests; default: the store's lock. */
  accountsLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * This relay's own machine id, the `<machine>` a named account's custody copy
   * is filed under. The account came from THIS machine's store (on a remote
   * hub, a PC's account imported into it), never from the box's origin PC
   * (#444 (b)). Default: the machine-id file.
   */
  machineId?: () => string | undefined;
  /**
   * On a hub with users: whether `account` belongs to box `boxId`'s owner.
   * `foreign` drops the update (a box never writes another person's login);
   * `unknown` (no owner can be read) drops it too. Absent: a hub without users,
   * every account is everyone's.
   */
  accountOwnership?: (
    boxId: string,
    agent: CredentialAgentKind,
    account: string,
  ) => Promise<'owned' | 'foreign' | 'unknown'>;
  /**
   * Whether box `boxId` must lose its `agent` login (its person was removed
   * while it was out of reach): its post is never stored or fanned out, and
   * since the post shows the box is running, `onPendingLoginClear` is told to
   * delete the login now. Absent: no box is ever marked.
   */
  pendingLoginClear?: (boxId: string, agent: CredentialAgentKind) => Promise<boolean>;
  onPendingLoginClear?: (boxId: string, agent: CredentialAgentKind) => void;
}

/**
 * Fails CLOSED: when the box registry cannot be read, the update is treated as
 * coming from a named account and dropped. A box that cannot be checked must
 * not be able to overwrite the default login everywhere; a default box simply
 * re-posts on its next refresh.
 */
export async function stateBoxAccount(boxId: string, agent: string): Promise<string | undefined> {
  let state;
  try {
    state = await readState();
  } catch {
    return UNVERIFIABLE_ACCOUNT;
  }
  const box = state.boxes.find((b) => b.id === boxId);
  return namedAccounts(box?.accounts)?.[agent];
}

/**
 * The account `agent` runs on in box `boxId`: the box's REGISTRATION first,
 * then `state.json`. A registration store that fails to answer is not "no
 * registration" (#442 review): the update is unverifiable, so it can never
 * route a named box's login into the default account. An absent registration
 * (a docker box the PC hub never registered) falls through to `state.json`.
 */
export async function registrationBoxAccount(
  store: {
    getBox(
      boxId: string,
      filter?: TenantFilter,
    ): Promise<{ accounts?: Record<string, string> } | undefined>;
  },
  boxId: string,
  agent: string,
): Promise<string | undefined> {
  let reg: { accounts?: Record<string, string> } | undefined;
  try {
    reg = await store.getBox(boxId, ALL_ORGANIZATIONS);
  } catch {
    return UNVERIFIABLE_ACCOUNT;
  }
  return namedAccounts(reg?.accounts)?.[agent] ?? (await stateBoxAccount(boxId, agent));
}

/** How long after a switch a mismatched login is taken for a refresh race. */
export const SWITCH_RACE_WINDOW_MS = 10 * 60_000;

export interface LastSwitch {
  at: number;
  from: string;
}

async function stateLastSwitch(boxId: string, agent: string): Promise<LastSwitch | undefined> {
  const box = (await readState()).boxes.find((b) => b.id === boxId);
  const last = (box?.accountSwitches ?? []).filter((s) => s.agent === agent).at(-1);
  const at = last ? Date.parse(last.at) : NaN;
  return last && Number.isFinite(at) ? { at, from: last.from } : undefined;
}

/** The single write this needs from a custody store (structural: no import cycle). */
export interface CredentialCustodyWriter {
  /** `sourceBoxId`: the box whose refresh this is, so a hub with users can file it by owner. */
  put(path: string, data: Buffer, sourceBoxId?: string): Promise<unknown>;
}

export interface CredentialsHandleResult {
  accepted: boolean;
  reason: string;
}

export class CredentialsFanout {
  private readonly log: (msg: string) => void;
  private readonly debounceMs: number;
  private readonly runPropagate: NonNullable<CredentialsFanoutDeps['runPropagate']>;
  private readonly backupPathFor?: (agent: CredentialAgentKind) => string;
  private readonly accountBackupPathFor: (agent: CredentialAgentKind, account: string) => string;
  private readonly machineId: () => string | undefined;
  private readonly accountKindFor: (
    agent: CredentialAgentKind,
    account: string,
  ) => Promise<string | undefined>;
  private readonly custody: CredentialCustodyWriter | null;
  private readonly accountOwnership: CredentialsFanoutDeps['accountOwnership'];
  private readonly pendingLoginClear: NonNullable<CredentialsFanoutDeps['pendingLoginClear']>;
  private readonly onPendingLoginClear: CredentialsFanoutDeps['onPendingLoginClear'];
  private readonly registeredAccounts: NonNullable<CredentialsFanoutDeps['registeredAccounts']>;
  private readonly ownerArgs: NonNullable<CredentialsFanoutDeps['ownerArgs']>;
  /** Boxes holding another login than their account's, per agent, since when (ms epoch). */
  private readonly mismatches = new Map<string, Map<string, number>>();
  private readonly boxAccountFor: (
    boxId: string,
    agent: CredentialAgentKind,
  ) => Promise<string | undefined>;
  private readonly runRepush: NonNullable<CredentialsFanoutDeps['runRepush']>;
  private readonly repushIntervalMs: number;
  private readonly lastRepush = new Map<string, number>();
  private readonly lastSwitch: (
    boxId: string,
    agent: CredentialAgentKind,
  ) => Promise<LastSwitch | undefined>;
  private readonly accountsLock: <T>(fn: () => Promise<T>) => Promise<T>;
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly chains = new Map<string, Promise<void>>();

  constructor(deps: CredentialsFanoutDeps) {
    this.log = deps.log;
    this.debounceMs = deps.debounceMs ?? 3_000;
    this.runPropagate = deps.runPropagate ?? defaultRunPropagate;
    this.runRepush = deps.runRepush ?? defaultRunRepush;
    this.registeredAccounts = deps.registeredAccounts ?? (() => Promise.resolve({}));
    this.ownerArgs = deps.ownerArgs ?? (() => Promise.resolve([]));
    this.repushIntervalMs = deps.repushIntervalMs ?? 60_000;
    this.lastSwitch = deps.lastSwitch ?? stateLastSwitch;
    this.backupPathFor = deps.backupPathFor;
    this.accountKindFor =
      deps.accountKindFor ??
      (async (agent, account) => findAccount(await readAccounts(), agent, account)?.kind);
    this.accountBackupPathFor =
      deps.accountBackupPathFor ??
      ((agent, account) => {
        const path = accountSecretPath(resolveAgentSpec(agent), account, STATE_DIR);
        if (!path) throw new Error(`agent '${agent}' declares no credential`);
        return path;
      });
    this.custody = deps.custody ?? null;
    this.accountOwnership = deps.accountOwnership;
    this.pendingLoginClear = deps.pendingLoginClear ?? (() => Promise.resolve(false));
    this.onPendingLoginClear = deps.onPendingLoginClear;

    this.accountsLock = deps.accountsLock ?? ((fn) => withAccountsLock(fn));
    this.boxAccountFor = deps.boxAccountFor ?? stateBoxAccount;
    this.machineId = deps.machineId ?? tryGetMachineId;
  }

  /**
   * Validate, newest-wins-gate, persist the host backup, and schedule the
   * fan-out. Fast (no box I/O); the propagate CLI does the slow work detached.
   */
  async handle(sourceBoxId: string, payload: unknown): Promise<CredentialsHandleResult> {
    const update = parseCredentialsUpdate(payload);
    if (!update) return { accepted: false, reason: 'invalid payload' };
    if (await this.pendingLoginClear(sourceBoxId, update.agent).catch(() => false)) {
      this.log(
        `credentials: box ${sourceBoxId} posted a ${update.agent} login it must lose (its person was removed); not stored, clearing it`,
      );
      this.onPendingLoginClear?.(sourceBoxId, update.agent);
      return { accepted: false, reason: 'login being removed' };
    }
    // Route by the SOURCE box's account (llm-accounts Phase 4): a box on a
    // named account holds that account's login, so it updates that account's
    // copy and fans out to that account's boxes only. ctl never names the
    // account — this lookup is why old images route correctly.
    const named = await this.boxAccountFor(sourceBoxId, update.agent);
    if (named === UNVERIFIABLE_ACCOUNT) {
      this.log(
        `credentials: ignored ${update.agent} update from box ${sourceBoxId} (its account cannot be verified)`,
      );
      return { accepted: false, reason: 'account unverifiable' };
    }
    const account = named ?? DEFAULT_ACCOUNT_ID;
    if (!(await this.ownedByBoxOwner(sourceBoxId, update.agent, account))) {
      return { accepted: false, reason: "account not the box owner's" };
    }
    const verdict = await this.acceptFor(update.agent, account, update.content, sourceBoxId);
    if (verdict.reason === IDENTITY_MISMATCH) {
      await this.onIdentityMismatch(update.agent, sourceBoxId, account, update.content);
    } else if (verdict.reason === IDENTITY_UNVERIFIABLE) {
      // A login that does not say whose it is: never stored. No re-push either:
      // the box's refresh may already have revoked the stored copy, and putting
      // it back would sign the box out. The flag shows on the box.
      this.log(
        `credentials: box ${sourceBoxId} posted a ${update.agent} login that does not say whose it is; not stored`,
      );
      this.flagLoginMismatch(sourceBoxId, update.agent, true);
    } else if (verdict.accepted || verdict.reason === 'unchanged') {
      this.flagLoginMismatch(sourceBoxId, update.agent, false);
    }
    return verdict;
  }

  /**
   * The agents box `boxId` holds another login for than its account's, and
   * since when. Kept until a matching update arrives (in memory: after a
   * restart the next mismatching post flags it again).
   */
  loginMismatchesOf(boxId: string): { agent: string; since: string }[] {
    return [...(this.mismatches.get(boxId) ?? new Map<string, number>())].map(([agent, at]) => ({
      agent,
      since: new Date(at).toISOString(),
    }));
  }

  private flagLoginMismatch(boxId: string, agent: string, on: boolean): void {
    const byAgent = this.mismatches.get(boxId) ?? new Map<string, number>();
    if (on) {
      if (!byAgent.has(agent)) byAgent.set(agent, Date.now());
    } else {
      byAgent.delete(agent);
    }
    if (byAgent.size > 0) this.mismatches.set(boxId, byAgent);
    else this.mismatches.delete(boxId);
  }

  /** Whether `account` is the source box owner's (always, on a hub without users). */
  private async ownedByBoxOwner(
    boxId: string,
    agent: CredentialAgentKind,
    account: string,
  ): Promise<boolean> {
    if (!this.accountOwnership) return true;
    const verdict = await this.accountOwnership(boxId, agent, account).catch(
      () => 'unknown' as const,
    );
    if (verdict === 'owned') return true;
    this.log(
      `credentials: ignored ${agent} update from box ${boxId} (account '${account}' is ${verdict === 'foreign' ? "not its owner's" : 'of an owner that cannot be read'})`,
    );
    return false;
  }

  /**
   * Gate `content` against `account`'s stored copy and, when it wins, store it,
   * mirror it into custody and schedule the account's fan-out.
   */
  private async acceptFor(
    agent: CredentialAgentKind,
    account: string,
    content: string,
    sourceBoxId: string,
  ): Promise<CredentialsHandleResult> {
    const isDefault = isDefaultAccount(account);
    // Read, gate and write under the credential's own lock, the one a hub's
    // account import takes too (llm-accounts Phase 9): neither may land an
    // older token over one the other wrote between its read and its write. A
    // named account's row check and its write are also one step under the
    // accounts lock, so an `accounts rm` cannot land between them and leave a
    // secret with no row. The credential lock is the outer one, the order the
    // import takes them in.
    const lockPath =
      (isDefault ? this.backupPathFor?.(agent) : this.accountBackupPathFor(agent, account)) ??
      resolveAgentSpec(agent).credential?.hostBackup;
    const store = () =>
      isDefault
        ? this.storeLogin(agent, account, content, sourceBoxId)
        : this.accountsLock(() => this.storeLogin(agent, account, content, sourceBoxId));
    const stored = lockPath ? await withFileLock(lockPath, store) : await store();
    if (!stored.accepted) return stored;
    const verdict = stored;
    await this.recordInCustody(agent, account, content, sourceBoxId);
    const label = isDefault ? agent : `${agent} account '${account}'`;
    this.log(
      `credentials: accepted ${label} update from box ${sourceBoxId} (${verdict.reason}); fan-out in ${String(this.debounceMs)}ms`,
    );
    this.schedule(agent, account, sourceBoxId);
    return { accepted: true, reason: verdict.reason };
  }

  /**
   * Gate `content` against the account's stored copy and write it when it wins.
   * Only a LOGIN account takes a login: a pasted-kind account's secret is its
   * token (a login there would replace it and break every box on it), and an
   * account the store no longer has must not be re-created by a late update
   * (`credentials rm` already removed it).
   */
  private async storeLogin(
    agent: CredentialAgentKind,
    account: string,
    content: string,
    sourceBoxId: string,
  ): Promise<CredentialsHandleResult> {
    const isDefault = isDefaultAccount(account);
    if (!isDefault) {
      const kind = await this.accountKindFor(agent, account).catch(() => undefined);
      if (kind !== 'login') {
        this.log(
          `credentials: ignored ${agent} update from box ${sourceBoxId} (account '${account}' is ${kind ?? 'not in the store'})`,
        );
        return { accepted: false, reason: `account '${account}' is ${kind ?? 'unknown'}` };
      }
    }
    const backupPath = isDefault
      ? this.backupPathFor?.(agent)
      : this.accountBackupPathFor(agent, account);
    const existing = await readCredentialBackup(agent, { backupPath });
    // On a hub with users (owners known), the strict gate: a login must say
    // whose it is. Only reached for an account the source box's owner owns
    // (handle checks). A hub without users keeps the plain gate.
    const verdict = this.accountOwnership
      ? shouldAcceptBoxCredentialUpdate(agent, content, existing, { ownerOwnsAccount: true })
      : shouldAcceptCredentialUpdate(agent, content, existing);
    if (!verdict.accept) return { accepted: false, reason: verdict.reason };
    if (!isDefault && backupPath) {
      // The account store's dir is owner-only, like `writeAccountSecret`'s.
      await mkdir(dirname(backupPath), { recursive: true, mode: 0o700 });
      await chmod(dirname(backupPath), 0o700).catch(() => {});
    }
    await writeCredentialBackup(agent, content, { backupPath });
    return { accepted: true, reason: verdict.reason };
  }

  /**
   * Mirror the accepted blob into custody, on a control box.
   *
   * Without this the freshest token lives ONLY in the host backup, and the next
   * hub create re-seeds that backup from custody — a copy that is only as new as
   * the last PC push. Since a refresh rotates the token, every box built after
   * that came up with a dead credential. Writing here is what makes custody
   * self-healing: the boxes refreshing their own tokens keep it current with no
   * PC involvement.
   *
   * Best-effort by design — a custody failure must not cost us the fan-out,
   * which is the part that fixes the boxes that are already running.
   */
  private async recordInCustody(
    agent: CredentialAgentKind,
    account: string,
    content: string,
    sourceBoxId: string,
  ): Promise<void> {
    if (!this.custody) return;
    try {
      const spec = resolveAgentSpec(agent);
      // An agent that declares no credential has nothing to mirror. Unreachable
      // via `handle` (`parseCredentialsUpdate` rejects such an agent), but this
      // is the write to custody -- the copy every later create seeds from -- so
      // it checks rather than trusting its caller.
      if (!spec.credential) return;
      const machine = isDefaultAccount(account) ? undefined : this.machineId();
      await this.custody.put(
        accountCustodyPath(agent, account, spec.credential.boxRelPath, machine),
        Buffer.from(content, 'utf8'),
        sourceBoxId,
      );
    } catch (err) {
      this.log(
        `credentials: could not record ${agent} in custody: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * The box holds another login than its record's account. Shortly after a
   * switch, a blob of the account it LEFT is a refresh of that login written
   * back by a request in flight: it is credited to that account (its refresh
   * token rotated, so the stored copy is now dead) and the record's account
   * goes back in, because the record is what the user chose. Any other login
   * is a person's own sign-in inside the box, which it keeps; it just never
   * reaches the account's other boxes.
   */
  private async onIdentityMismatch(
    agent: CredentialAgentKind,
    boxId: string,
    account: string,
    content: string,
  ): Promise<void> {
    const last = await this.lastSwitch(boxId, agent).catch(() => undefined);
    if (
      last &&
      Date.now() - last.at <= SWITCH_RACE_WINDOW_MS &&
      last.from !== account &&
      (await this.ownedByBoxOwner(boxId, agent, last.from))
    ) {
      const r = await this.acceptFor(agent, last.from, content, boxId);
      // Accepted, unchanged or older: it is the left account's login either way.
      if (r.reason !== IDENTITY_MISMATCH && !r.reason.startsWith('account ')) {
        this.repush(agent, boxId, account);
        return;
      }
    }
    // Outside the switch window the box simply holds another login than its
    // account's. It is never stored or fanned out; the account's own login goes
    // back into the box (rate-limited), and the box is flagged until a matching
    // update arrives, so a later refresh of the foreign login cannot reach any
    // other account's copies.
    this.log(
      `credentials: box ${boxId} signed in another ${agent} login than account '${account}'; not fanned out`,
    );
    this.flagLoginMismatch(boxId, agent, true);
    this.repush(agent, boxId, account);
  }

  private repush(agent: CredentialAgentKind, boxId: string, account: string): void {
    const key = `${agent}\u0000${boxId}`;
    const now = Date.now();
    if (now - (this.lastRepush.get(key) ?? -Infinity) < this.repushIntervalMs) return;
    this.lastRepush.set(key, now);
    this.log(
      `credentials: box ${boxId} holds another ${agent} login than account '${account}'; putting the account's back`,
    );
    Promise.all([this.registeredAccounts(agent).catch(() => ({})), this.ownerArgs(agent, account)])
      .then(([registered, extra]) => this.runRepush(agent, boxId, account, registered, extra))
      .catch((err: unknown) => {
        this.log(
          `credentials: ${agent} re-push to box ${boxId} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  /** Debounce + serialize per (agent, account): two accounts never share a chain. */
  private schedule(agent: CredentialAgentKind, account: string, sourceBoxId: string): void {
    const key = `${agent}\u0000${account}`;
    const existing = this.pending.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.pending.delete(key);
      const prev = this.chains.get(key) ?? Promise.resolve();
      const next = prev
        .then(async () =>
          this.runPropagate(
            agent,
            sourceBoxId,
            account,
            await this.registeredAccounts(agent).catch(() => ({})),
            await this.ownerArgs(agent, account),
          ),
        )
        .catch((err: unknown) => {
          this.log(
            `credentials: ${agent} (${account}) fan-out failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      this.chains.set(key, next);
    }, this.debounceMs);
    timer.unref();
    this.pending.set(key, timer);
  }

  /**
   * Run `fn` (a full fan-out of `account`'s stored login, e.g. the hub's
   * renew) on the same per-(agent, account) chain as the refresh fan-outs, so
   * the two never push at once. A refresh fan-out still waiting on its debounce
   * is dropped: `fn` pushes the same stored copy to every box, a superset.
   */
  async runExclusive<T>(agent: string, account: string, fn: () => Promise<T>): Promise<T> {
    const key = `${agent}\u0000${account}`;
    const waiting = this.pending.get(key);
    if (waiting) {
      clearTimeout(waiting);
      this.pending.delete(key);
    }
    const prev = this.chains.get(key) ?? Promise.resolve();
    const run = prev.then(fn);
    // The chain itself never rejects: a failed renew must not fail the next refresh.
    this.chains.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /** Pending debounce timers + in-flight chain, for tests/shutdown. */
  async flush(): Promise<void> {
    for (const [agent, timer] of this.pending) {
      clearTimeout(timer);
      this.pending.delete(agent);
      void agent;
    }
    await Promise.all([...this.chains.values()]);
  }
}

/**
 * Spawn `agentbox credentials propagate` via the CLI entry the daemon was
 * started with — the CLI owns provider resolution and per-box transports
 * (same pattern as the checkpoint/cp host actions).
 */
/** `--registered box=account` flags: each registration's account for the agent. */
function registeredArgs(registered: Readonly<Record<string, string>> | undefined): string[] {
  return Object.entries(registered ?? {}).flatMap(([id, a]) => ['--registered', `${id}=${a}`]);
}

async function defaultRunPropagate(
  agent: CredentialAgentKind,
  sourceBoxId: string,
  account: string,
  registered?: Readonly<Record<string, string>>,
  extraArgs: readonly string[] = [],
): Promise<void> {
  await runPropagateCli(
    agent,
    ['--source-box', sourceBoxId, ...registeredArgs(registered), ...extraArgs],
    account,
  );
}

async function defaultRunRepush(
  agent: CredentialAgentKind,
  boxId: string,
  account: string,
  registered?: Readonly<Record<string, string>>,
  extraArgs: readonly string[] = [],
): Promise<void> {
  await runPropagateCli(
    agent,
    ['--box', boxId, ...registeredArgs(registered), ...extraArgs],
    account,
  );
}

async function runPropagateCli(
  agent: CredentialAgentKind,
  target: string[],
  account: string,
): Promise<void> {
  const entry = process.env['AGENTBOX_CLI_ENTRY'];
  if (!entry) {
    throw new Error('AGENTBOX_CLI_ENTRY not set; cannot run credential propagate host-side');
  }
  const result = await execa(
    process.execPath,
    [
      entry,
      'credentials',
      'propagate',
      '--agent',
      agent,
      ...target,
      // Only for a named account: an older CLI then still parses a default
      // fan-out, which is the only kind it can route.
      ...(isDefaultAccount(account) ? [] : ['--account', account]),
    ],
    { reject: false, timeout: 300_000 },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `credentials propagate exited ${String(result.exitCode)}: ${String(result.stderr).slice(-300)}`,
    );
  }
}
