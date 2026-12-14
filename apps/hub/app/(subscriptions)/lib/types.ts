// The accounts part of the HubBackend (lib/boxes/backend-types.ts): what the
// account and sign-in backends answer. Pure types, like that file.
import type { AccountResult } from '@/lib/boxes/backend-types';
import type { AccountLimits } from './account-limits';

// Named LLM accounts (docs/llm-accounts-plan.md, Phase 5): `/api/v1/accounts`.
// The accounts of the machine whose store this hub owns. Never a secret.
/** One account as the API shows it. */
export interface AccountView {
  agent: string;
  id: string;
  kind: AccountKind;
  identity?: AccountIdentity;
  /** Whether a secret is stored for it (a login whose capture failed has none). */
  hasSecret: boolean;
  /**
   * Names of the boxes whose usage counts under this account: running it
   * (the default account included), or borrowing it as model auth.
   */
  boxes: string[];
  /**
   * Plan limits, one window per limit the source reports (hub settings 3b).
   * Absent = no data (an API key, a claude login with no running box yet, a
   * codex account with no session), never 0%.
   */
  limits?: AccountLimits;
  /** Whether the credential works, from what the boxes saw (docs/credentials-tui-plan.md). */
  auth: AccountAuthView;
  /** Set when this account is the agent's default for new boxes, per config layer. */
  default?: { global?: true; project?: true };
  /** Whose subscription it is, on a hub with users (absent: the first owner's, or no users). */
  owner?: { id: string; name: string };
  /** The name its owner asked for, when the id had to differ (`work_2` for `work`). */
  name?: string;
  /** A person's own default login (shown as "<name>'s default"). */
  personalDefault?: true;
  /** Raw owner id, for the procedures' filter; stripped before it leaves the hub. */
  ownerUserId?: string;
  /**
   * The PC accounts imported into this hub account (llm-accounts Phase 9):
   * the PC's machine id, its label, and the PC's own name for it. Absent on a
   * hub nothing was imported into (a local hub).
   */
  importedFrom?: Array<{ machine: string; machineLabel?: string; id: string }>;
}

/** One item's outcome of `POST /api/v1/accounts/import`. */
export interface AccountImportResultView {
  agent: string;
  /** The PC's own name. */
  id: string;
  /** The hub account it is now (absent when refused or removed). */
  hubId?: string;
  action: 'created' | 'merged' | 'updated' | 'kept' | 'renamed' | 'removed' | 'refused';
  reason: string;
}

/**
 * `revoked`: a box's agent had the credential refused, and no real reply or new
 * secret has landed since. `expiring`: a setup token within 30 days of its
 * one-year life. `ok`: no evidence against it.
 */
export interface AccountAuthView {
  state: 'ok' | 'expiring' | 'revoked';
  /** ISO time of the evidence (the refusal, or the token's expiry). */
  since?: string;
  /** The box whose agent saw the refusal. */
  box?: string;
  /** The agent's own error code (`authentication_failed`), or `credentials-dead`. */
  detail?: string;
  /**
   * The signal: `transcript` (the agent's refusal on a turn) or `box` (ctl saw
   * the box's login file signed out, no turn needed).
   */
  source?: 'transcript' | 'box';
}

/** Where a new box's account for one agent comes from (`credentials use`). */
export interface AccountDefaultView {
  account: string;
  source: 'project' | 'global' | 'default';
  project?: string;
  global?: string;
}

/** `PUT /api/v1/accounts/default`. */
export interface SetAccountDefaultInput {
  agent: string;
  /** null clears the setting in that layer. */
  account: string | null;
  scope: 'global' | 'project';
  /** The project folder (absolute), for `scope: 'project'`. */
  project?: string;
}

/** `POST /api/v1/accounts/:agent/:id/renew`: the fan-out's outcome. */
export interface AccountRenewView {
  pushed: number;
  failed: number;
  /** The fan-out's own lines (one per target). */
  output: string[];
}

/**
 * A hub-driven sign-in (`/api/v1/accounts/:agent/:id/login`). `state`:
 * `starting` (preparing the login container) → `awaiting-code` (open `url`,
 * then post the code) or `awaiting-approval` (open `url`, enter `userCode`;
 * nothing to post) → `exchanging` → `pushing` (stored; fanning it out to the
 * account's boxes) → `done`; or `error` (`error` says why; `cancelled` after a
 * DELETE). Never carries a secret.
 */
export interface AccountLoginView {
  session: string;
  agent: string;
  account: string;
  /** `add`: a new account; `renew`: a new login for an existing one. */
  mode: 'add' | 'renew';
  state:
    | 'starting'
    | 'awaiting-code'
    | 'awaiting-approval'
    | 'exchanging'
    | 'pushing'
    | 'done'
    | 'error';
  url?: string;
  userCode?: string;
  /** With `awaiting-code`: the browser's code, or a secret the agent asks for. */
  input?: { kind: 'code' } | { kind: 'secret'; label: string };
  /** A refused code; the sign-in still waits for a fresh one. */
  lastError?: string;
  error?: string;
  identity?: AccountIdentity;
  /**
   * With `error`: the browser signed in another identity than the account
   * holds; nothing was stored. Start again with `replace: true` to store it.
   */
  mismatch?: { stored: AccountIdentity; signedIn: AccountIdentity };
  /** With `done`: the fan-out to the account's boxes. */
  renew?: AccountRenewView & { error?: string };
  startedAt: string;
  updatedAt: string;
}

export interface AccountLoginBackend {
  /**
   * Body `{ mode?: 'add' | 'renew', replace?: boolean }`; a new name is
   * normalized like `POST /accounts`. `replace` stores a login of another
   * identity than the account's (refused otherwise).
   */
  startAccountLogin(
    agent: string,
    id: string,
    input: unknown,
  ): Promise<AccountResult<AccountLoginView>>;
  getAccountLogin(
    agent: string,
    id: string,
    session?: string,
  ): Promise<AccountResult<AccountLoginView>>;
  /** Body `{ code, session? }`; answers once the code is taken, refused or failed. */
  submitAccountLoginCode(
    agent: string,
    id: string,
    input: unknown,
  ): Promise<AccountResult<AccountLoginView>>;
  /** `session`: cancel only that sign-in (another client's stays). */
  cancelAccountLogin(
    agent: string,
    id: string,
    session?: string,
  ): Promise<AccountResult<AccountLoginView>>;
}

/** An agent that can hold named accounts, and which kinds. */
export interface AccountAgentView {
  id: string;
  kinds: readonly AccountKind[];
}

/** What the hub does when a box's account is at its limit. */
export interface AccountPolicyView {
  onLimit: 'ask' | 'switch';
}

export interface AccountBackend {
  /** `project`: an absolute folder, to mark (and report) that project's defaults too. */
  listAccounts(opts?: { project?: string }): Promise<{
    accounts: AccountView[];
    agents: AccountAgentView[];
    /** Per agent, the account a new box gets and where that comes from. */
    defaults?: Record<string, AccountDefaultView>;
    /** Set instead of `defaults` when the config can't be read. */
    defaultsError?: string;
    /**
     * `accounts.json` exists but cannot be trusted (the message names the file).
     * Only the `default`s are listed then, and every change is refused.
     */
    storeError?: string;
    /** The machine id these accounts belong to (custody keys named accounts by it). */
    machine?: string;
  }>;
  getAccountDefaults(opts?: {
    project?: string;
  }): Promise<AccountResult<Record<string, AccountDefaultView>>>;
  setAccountDefault(input: unknown): Promise<AccountResult<Record<string, AccountDefaultView>>>;
  /** Fan the account's stored login out to the boxes on it. */
  renewAccount(
    agent: string,
    id: string,
    opts?: { boxIds?: readonly string[] },
  ): Promise<AccountResult<AccountRenewView>>;
  /** `accounts.onLimit` from this machine's global config (hub settings 3c). */
  getAccountPolicy(): Promise<AccountPolicyView>;
  setAccountPolicy(input: unknown): Promise<AccountResult<AccountPolicyView>>;
  /** A pasteable kind (`api-key` / `setup-token`); a login is interactive only. */
  addPastedAccount(
    input: unknown,
    owner?: { userId?: string; firstOwner: string | null; admin?: boolean },
  ): Promise<AccountResult<AccountView & { applied?: AccountRenewView }>>;
  /** A PC's logins and keys into this hub's store (Phase 9). */
  importAccounts(input: unknown): Promise<AccountResult<AccountImportResultView[]>>;
  removeAccount(
    agent: string,
    id: string,
    /**
     * `force`: even while boxes record it (a person's removal: their boxes keep
     * naming the deleted account, so no refresh of theirs is ever stored).
     */
    opts?: { force?: boolean },
  ): Promise<
    AccountResult<{
      volumeRemoved: boolean;
      volumeError?: string;
      defaultsCleared?: string[];
      defaultsError?: string;
    }>
  >;
}

export type AccountKind = 'login' | 'setup-token' | 'api-key';

export type { AccountLimits, AccountLimitWindow } from './account-limits';

export interface AccountIdentity {
  email?: string;
  org?: string;
  plan?: string;
}
