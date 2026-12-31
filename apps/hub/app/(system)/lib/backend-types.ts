// The system domain's part of the host backend's interface (lib/boxes/
// backend-types.ts HubBackend extends SystemBackend), and the views its routes
// answer: provider setup and bakes, fleet prune, host-app open targets,
// remote-docker host aliases, and the git settings (committer identity, GitHub
// access and accounts). Pure types: the Next bundle and the custom server share it.
import type { TenantFilter } from '@agentbox/core';
import type { GitAccountView, GitOwnerAdoption } from '@agentbox/relay';
import type {
  AccountResult,
  ActionResult,
  CreateBoxResult,
  OpenInApp,
} from '../../../lib/boxes/backend-types';
import type { ProviderOption, ProviderSizeCheck } from '../../../lib/boxes/types';

// One app's install/eligibility, as reported by the CLI's `open --targets --json`.
// `providers` (when present) limits the app to boxes on those providers (e.g.
// codex -> ['hetzner']); omitted means any provider.
export interface OpenTargetInfo {
  available: boolean;
  /** Why the app is unavailable (install hint); present only when !available. */
  reason?: string;
  providers?: string[];
}

export type OpenTargetsReport = Record<OpenInApp, OpenTargetInfo>;

// `supported` is false when the hub can't launch host GUI apps at all (a remote
// hub profile, or a non-macOS host) — the UI then shows no Open-in controls.
// `targets` is null in that case, or when the host probe failed.
export interface OpenTargets {
  supported: boolean;
  targets: OpenTargetsReport | null;
}

// ── prune (fleet cleanup) ──

// Local (docker) prune outcome — mirrors sandbox-docker's PruneResult (duplicated
// to keep @agentbox/* out of the Next bundle, like OPEN_IN_APPS above) plus the
// orphan per-project config dirs the --all tier removes.
export interface PruneResultView {
  removedRecords: string[];
  removedContainers: string[];
  removedVolumes: string[];
  removedSnapshotDirs: string[];
  removedBoxDirs: string[];
  removedCheckpointImages: string[];
  dryRun: boolean;
}

export interface PruneGeneralView {
  kind: 'general';
  result: PruneResultView;
  projectConfigs: string[];
}

// One untracked cloud sandbox the credentials can see but this fleet doesn't track.
export interface CloudOrphanView {
  sandboxId: string;
  name?: string;
  state?: string;
  createdAt?: string;
}

export interface PruneCloudView {
  kind: 'cloud';
  provider: string;
  dryRun: boolean;
  orphans: CloudOrphanView[];
  deleted: number;
  failed: number;
  // Control-box registrations reaped for the deleted sandboxes (0 on a dry run).
  reaped: number;
}

export type PruneView = PruneGeneralView | PruneCloudView | { kind: 'error'; error: string };

// One remote-docker host alias, as surfaced by the hub API.
export interface RemoteDockerHostView {
  alias: string;
  /** The SSH connection string the alias resolves to. */
  ssh: string;
  /** Whether the box image is baked on this host (from the prepared-state record). */
  baked: boolean;
  bakedImageRef?: string;
  /** Whether this alias is the configured default (box.remoteDockerHost). */
  default: boolean;
  /**
   * True when this hub holds its own key for the host — i.e. the entry was
   * shared with it rather than registered from its own `~/.ssh/config`.
   */
  managedKey?: boolean;
}

/** `GET/PUT /api/v1/settings/git-identity`: the hub's default committer identity. */
export interface GitIdentityView {
  identity: { name: string; email: string } | null;
  /** Set on an `ifUnset` write that found an identity already in force. */
  unchanged?: true;
}

export interface GitIdentityBackend {
  getHubGitIdentity(): Promise<GitIdentityView>;
  /** `{ identity: {name, email} | null, ifUnset? }`. */
  setHubGitIdentity(input: unknown): Promise<AccountResult<GitIdentityView>>;
}

/** Where a GitHub App is installed (`GET /app/installations`). */
export interface GitAccessInstallation {
  account: string;
  repositories: 'all' | 'selected';
}

export interface GitAccessApp {
  id: string;
  name?: string;
  slug?: string;
  url?: string;
  owner?: string;
  installations?: GitAccessInstallation[];
}

/**
 * `GET /api/v1/settings/git-access`: how this hub reaches GitHub. `local` = the
 * PC's own git and `gh`; `gh` = a token `hub setup` copied to the control box;
 * `app` = a GitHub App leasing 1-hour single-repo tokens. Never carries a token.
 */
export interface GitAccessView {
  mode: 'local' | 'gh' | 'app';
  /** The GitHub host the credential is for (`github.com` unless `GH_HOST`). */
  host: string;
  /** `local`: the PC's `gh` login; `gh`: the account the hub's token resolves to. */
  login?: string;
  /** `gh` only: whether the hub holds a token at all. */
  tokenPresent?: boolean;
  /** `gh` only: GitHub answered 401 for the token. */
  tokenRejected?: true;
  /**
   * `app`: the App boxes lease from. `gh`: present (id only) when an App is
   * configured too, because the create worker clones through it.
   */
  app?: GitAccessApp;
  /** Why `login` / `app` details are missing, when a lookup failed. */
  error?: string;
}

export interface GitAccessBackend {
  getGitAccess(): Promise<GitAccessView>;
}

/** `GET /api/v1/settings/git-accounts` (docs/hub-git-accounts-plan.md). Never a token. */
export interface GitAccountsListView {
  /** False off a control box in `hub.gitAuth=gh` mode; `reason` says why. */
  available: boolean;
  reason?: string;
  accounts: GitAccountView[];
}

/** What GitHub said about a token, before anything is stored. */
export interface GitAccountCheckView {
  host: string;
  login: string;
  /** Classic token scopes (`X-OAuth-Scopes`); empty for fine-grained tokens. */
  scopes: string[];
  /** The scopes far beyond what the hub needs. */
  overbroad: string[];
  /** Read access to the known repos of the named owners. */
  access: { repo: string; ok: boolean; status: number }[];
  warnings: string[];
}

export interface GitAccountAddView {
  account: GitAccountView;
  check: GitAccountCheckView;
  warnings: string[];
  /** Owners `replace` moved off another login. */
  moved: { owner: string; from: string }[];
}

export interface GitAccountRemoveView {
  host: string;
  login: string;
  owners: string[];
  /** The whole account went (not just one owner). */
  accountRemoved: boolean;
}

/** A hub-run `gh auth login` device sign-in. Never carries the token. */
export interface GitAccountLoginView {
  session: string;
  host: string;
  owners: string[];
  /**
   * `starting` until gh prints the code; `waiting` for the user to approve it;
   * `saving` while the token is checked and stored; then `done`, `error` or
   * `cancelled`.
   */
  state: 'starting' | 'waiting' | 'saving' | 'done' | 'error' | 'cancelled';
  userCode?: string;
  url?: string;
  /** Set on `done`. */
  result?: GitAccountAddView;
  error?: string;
  startedAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface GitAccountsBackend {
  listGitAccounts(): Promise<GitAccountsListView>;
  checkGitAccountToken(input: unknown): Promise<AccountResult<GitAccountCheckView>>;
  /** `by`: the person adding it (their removal deletes it). */
  addGitAccount(input: unknown, by?: string | null): Promise<AccountResult<GitAccountAddView>>;
  removeGitAccount(
    host: string,
    login: string,
    owner?: string,
  ): Promise<AccountResult<GitAccountRemoveView>>;
  startGitAccountLogin(
    input: unknown,
    by?: string | null,
  ): Promise<AccountResult<GitAccountLoginView>>;
  getGitAccountLogin(session: string): Promise<AccountResult<GitAccountLoginView>>;
  cancelGitAccountLogin(session: string): Promise<AccountResult<GitAccountLoginView>>;
  /**
   * Once per `(host, login)` at boot on a hub with users: the default token
   * (`hub setup`) becomes a `hub-default` account. What it did, for tests.
   */
  migrateDefaultGitToken?(
    token: string | undefined,
    host: string,
  ): Promise<'off' | 'no-token' | 'already-done' | 'account-exists' | 'added' | 'retry'>;
  /** The resolver's adopt policy for a repo nothing serves (one-member hub only). */
  adoptGitAccountOwner?(ref: {
    host: string;
    owner: string;
    repo: string;
  }): Promise<GitOwnerAdoption>;
}

export interface SystemBackend extends GitIdentityBackend, GitAccessBackend, GitAccountsBackend {
  // ── providers ──
  // The provider rows of the dashboard state (`getData().providers`), without
  // building the rest of it. Backs plain GET /api/v1/providers.
  providers(): Promise<ProviderOption[]>;
  // Provider list enriched with base-image freshness (`baseStatus`/
  // `baseStaleReason`). Off the getData() hot path — computing it loads provider
  // code + hashes the runtime build context (memoized with a short TTL). Backs
  // GET /api/v1/providers?freshness=1 so the default endpoint stays fast.
  // `expandRemoteDockerHosts` (create pickers only) replaces the single
  // remote-docker entry with one `docker:<alias>` option per registered host.
  providersWithFreshness(opts?: { expandRemoteDockerHosts?: boolean }): Promise<ProviderOption[]>;
  // Persist a provider's credentials (validated against the cloud, then written
  // to ~/.agentbox/secrets.env). `fields` is provider-specific (e.g. { apiKey },
  // { token }, { token, teamId?, projectId? }). Never returns secret values.
  setProviderCredentials(id: string, fields: Record<string, string>): Promise<ActionResult>;
  // Would creating a box at `size` on this provider actually get that size?
  // Most backends honour a size per create and answer `false`. Daytona and e2b
  // fix resources when the base is baked and discard anything else, so they
  // answer `true` with the sentence to show the user — which is what lets a
  // create form re-bake only when it has to, instead of on every size change.
  // A provider with no `sizeIgnoredReason` hook answers `false`.
  // With `location`, also asks the provider's live catalog (`checkPlacement`)
  // whether that size (empty = the configured default) exists there.
  checkProviderSize(
    id: string,
    size: string,
    where?: { location?: string; agent?: string; projectId?: string; tenant?: TenantFilter },
  ): Promise<ProviderSizeCheck>;
  // Enqueue a background image-bake (prepare) job for a provider; returns the
  // jobId (progress streams over the per-job log SSE, like create). Reuses an
  // in-flight bake for the same provider if one exists.
  prepareProvider(
    id: string,
    opts?: {
      force?: boolean;
      /** Each agent's declared settings, keyed by agent id. */
      agentSettings?: Readonly<Record<string, Readonly<Record<string, string | boolean>>>>;
      /** Agents to bake into the base. Omitted/empty = agentless. */
      agents?: string[];
      build?: boolean;
      size?: string;
      location?: string;
      name?: string;
    },
  ): Promise<CreateBoxResult>;

  // ── prune (fleet cleanup) ──
  // Without `provider` (or provider === 'docker'): remove orphan docker records/
  // resources (`pruneBoxes`) + orphan project configs. With a cloud provider:
  // enumerate untracked sandboxes, and (when !dryRun) delete them + reap their
  // control-box registrations.
  // `filter`: whose caller asks; a sandbox another organization registered is not an orphan.
  pruneFleet(
    opts: { all?: boolean; dryRun?: boolean; provider?: string },
    filter?: TenantFilter,
  ): Promise<PruneView>;

  // ── host "open in" launchers ──
  // Which host apps are installed + provider-eligible, for the detail-page menu.
  // `supported: false` when the hub can't launch host GUIs (remote/non-macOS).
  openTargets(): Promise<OpenTargets>;

  // ── remote-docker host aliases (~/.agentbox/remote-docker-hosts.json) ──
  // List the registered remote-docker host aliases with their baked/default state.
  listRemoteDockerHosts(): Promise<RemoteDockerHostView[]>;
  // Register an alias -> SSH connection: validates + probes the host (ssh + docker)
  // before saving. Does NOT bake the image (would block for minutes). `default`
  // also pins it as box.remoteDockerHost (global).
  //
  // `connection` + `identity` arrive when another machine SHARES one of its
  // engines with this hub: the ssh string may be an alias only that machine can
  // resolve, so the sender includes the `ssh -G` expansion and a private key
  // minted for us. The key is written to this hub's own key dir (0600) and the
  // probe runs with it, so success means WE can reach the engine.
  addRemoteDockerHost(
    alias: string,
    ssh: string,
    opts?: {
      default?: boolean;
      connection?: { host: string; user?: string; port?: number };
      identity?: string;
    },
  ): Promise<ActionResult>;
  // Forget an alias: drops it from the registry + baked-image record, clears the
  // global default if it pointed here. Returns the box names created against the
  // alias (now unreachable) so the caller can warn. Local record only.
  removeRemoteDockerHost(
    alias: string,
  ): Promise<{ ok: true; boxesAffected: string[] } | { ok: false; error: string }>;
  // Enqueue a background bake of the box image on one host (async; returns the
  // jobId — progress streams over GET /jobs/{id}/logs, like prepareProvider).
  // Reuses an in-flight bake for the same host if one exists.
  bakeRemoteDockerHost(alias: string): Promise<CreateBoxResult>;
}
