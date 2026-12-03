/**
 * Resident create worker for the control box (hetzner profile). Runs IN the hub
 * process — the SQLite single-writer constraint (phase 1) means the queue's
 * consumer must share the store, not contend on the file from a second
 * container. Gated by `AGENTBOX_HUB_WORKER=on`; the localhost profile never
 * starts it.
 *
 * It builds a `CreateBoxFn` from the shared `makeControlPlaneCreateBox`
 * orchestration (lease → local clone → `provider.create`) and drains the
 * `/remote/boxes` queue on an interval. Node-only — loaded by `server.ts`, never
 * by Next.
 */
import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { homedir, hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  loadEffectiveConfig,
  parseProviderSpec,
  tryGetMachineId,
  withFileLock,
} from '@agentbox/config';
import {
  createAccountImporter,
  resolveHubCreateAccounts,
} from '../app/(subscriptions)/lib/account-import.js';
import {
  cloneRepoWithLfs,
  drainOneCreateJob,
  FsCustodyStore,
  GitHubAppLeaser,
  loadGitHubAppConfig,
  makeControlPlaneCreateBox,
  parseGitRemote,
  queueLogPath,
  QUEUE_LOGS_DIR,
  toAuthedHttpsUrl,
  toHttpsUrl,
  type CreateBoxFn,
  type CreateJobResult,
  type Store,
} from '@agentbox/relay/control-plane';
// The full library entry: the timeline sink is host-side state, not part of the
// lean control-plane surface the Next app imports.
import {
  activityPlacement,
  canonicalActivityProvider,
  jobDurationMs,
  recordActivity,
  timelineSink,
  activeGitHubCredentials,
  gitAccountForRemote,
  type GitHubAppConfig,
} from '@agentbox/relay';
import {
  accountDefaults,
  agentSourceIds,
  AGENT_SYNC_SPECS,
  boxNameBasisFromOriginUrl,
  boxSshDirForProvider,
  decodePastedSecret,
  readCredentialBackup,
  resolveHostCredentialFile,
  shouldAcceptCredentialUpdate,
  writeCredentialBackup,
  withAccountsLock,
  readAccounts,
  readAccountSecret,
  type AccountStoreOptions,
  readState,
  recordBoxReady,
  STATE_DIR,
} from '@agentbox/sandbox-core';
import {
  applyProjectSeedForRepo,
  startDetachedCloudAgent,
  type MaterializedCarryEntry,
} from '@agentbox/sandbox-cloud';
import {
  ACCOUNTS_CUSTODY_SEGMENT,
  ALL_ORGANIZATIONS,
  DEFAULT_TENANT_SCOPE,
  accountIdProblem,
  accountSecretPath,
  explicitTenant,
  findAccount,
  isDefaultAccount,
  custodyStoragePath,
  ownerStampOf,
  resolveAgentLauncher,
  resolveOwnerAccount,
  accountOwnedBy,
  toQueueKind,
  type BoxOwnerStamp,
  type ResolvedCarryEntry,
  type TenantScope,
} from '@agentbox/core';
import { custodyFirstOwner } from '../app/(system)/lib/custody-slots.js';
import { userNames } from '../app/(iam)/lib/people.js';
import { boxCreateGitIdentity } from '../app/(user)/lib/git-identity.js';
import {
  ensurePersonalDefault,
  personalChoices,
  storePersonalDefaultLogin,
} from '../app/(subscriptions)/lib/account-owners.js';
import {
  projectScopeInfo,
  rememberRepoScope,
  repoSetScopeInfo,
  repoScopeInfo,
  repoScopeLabel,
  resolveWorkerCheckpoint,
} from '../app/(projects)/lib/checkpoints.js';
import { setRelayNotice } from '@agentbox/sandbox-docker';
import { hydratePreparedFromCustody } from './prepared-hydrate.js';
import { HUB_WORKER_CLONE_PREFIX } from '../app/(projects)/lib/project-key.js';
import {
  createMultiRepoStore,
  type MultiRepoStore,
} from '../app/(projects)/lib/multi-repo-store.js';
import { isKnownRepo, readCommittedRepos } from '../app/(projects)/lib/committed-repos.js';
import type { PendingPrompts } from '@agentbox/relay';
import { randomUUID } from 'node:crypto';
import { createStartsSession, resolveCreateAgentSpec } from '../app/(boxes)/lib/create-agent.js';
import { isRuntimeProviderName, loadProviderModuleByName } from './provider-importers.js';
import type { QueueAgentKind, TenantFilter } from '@agentbox/core';

const execFileAsync = promisify(execFile);

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}

async function runGit(
  args: string[],
  env?: Record<string, string>,
  timeoutMs?: number,
): Promise<void> {
  await execFileAsync('git', args, {
    maxBuffer: 64 * 1024 * 1024,
    env: env ? { ...process.env, ...env } : process.env,
    ...(timeoutMs ? { timeout: timeoutMs } : {}),
  });
}

/**
 * Whose custody login a hub-built box is seeded from. `firstOwner` is null on a
 * hub without users: the logins are then stored as named.
 */
export interface SeedOwner {
  /** The box's owner (the job's stamp); absent means the first owner. */
  ownerUserId?: string | null;
  /** The hub's first owner, whose slot the shared host backup files mirror. */
  firstOwner?: string | null;
}

/** The person a hub-built box's default logins come from, or null with no users. */
export function seedSlotUser(owner: SeedOwner): string | null {
  if (!owner.firstOwner) return null;
  return owner.ownerUserId || owner.firstOwner;
}

/**
 * Materialize the custody `agents/` scope into the host credential-backup files
 * `provider.create`'s seed step reads (`~/.agentbox/<id>-credentials.json`). So a
 * PC `credentials push` (phase 2) is what logs hub-created boxes in — one code
 * path, no second credential list.
 *
 * On a hub with users each person's login is in their own custody slot. The
 * first owner's lands in the shared backup files, as before; another owner's
 * in their own default login row (`personalDefault`), the account their boxes
 * run on.
 */
export async function seedHostBackupsFromCustody(
  custody: Pick<FsCustodyStore, 'get' | 'list'>,
  log: (l: string) => void,
  /** Override the account secrets' root (tests); default `~/.agentbox`. */
  stateDir: string = STATE_DIR,
  /** This hub's machine id (tests); default: the machine-id file. */
  machine: string | undefined = tryGetMachineId(),
  owner: SeedOwner = {},
): Promise<void> {
  await seedAccountSecretsFromCustody(custody, log, stateDir, machine);
  const slotUser = seedSlotUser(owner);
  const ownBackups = slotUser !== null && slotUser !== owner.firstOwner;
  for (const spec of AGENT_SYNC_SPECS) {
    // Nothing was ever uploaded for an agent that declares no credential.
    if (!spec.credential) continue;
    const named = `agents/${spec.id}/${spec.credential.boxRelPath}`;
    const custodyPath = slotUser ? `users/${slotUser}/${named}` : named;
    const backupPath = spec.credential.hostBackup;
    const label = ownBackups
      ? `${spec.id} credentials of user ${slotUser}`
      : `${spec.id} credentials`;
    try {
      const found = await custody.get(custodyPath);
      if (!found) continue;
      const incoming = found.data.toString('utf8');
      if (ownBackups) {
        const r = await storePersonalDefaultLogin(spec.id, slotUser, incoming, {
          stateDir,
          path: join(stateDir, 'accounts.json'),
        });
        log(
          r.accept
            ? `seeded ${label} from custody into ${r.row.id} (${r.reason})`
            : `kept the local ${label} (custody copy ${r.reason})`,
        );
        continue;
      }
      // NEVER downgrade. This used to overwrite unconditionally, which is how a
      // box came up logged out: a box's refreshed token had just landed in the
      // host backup (via CredentialsFanout), and the next create replaced it with
      // custody's hours-old copy. Claude's OAuth refresh ROTATES the refresh
      // token, so an older blob isn't merely expired — it is dead, and the box
      // cannot recover from it. Same newest-wins rule the fanout applies.
      // Under the credential's own lock, the one the relay's fan-out and the
      // account import take: a rotation landing between this read and this
      // write must not be replaced by custody's older copy.
      const verdict = await withFileLock(backupPath, async () => {
        const existing = await readCredentialBackup(spec.id, { backupPath });
        const v = shouldAcceptCredentialUpdate(spec.id, incoming, existing);
        if (v.accept) await writeCredentialBackup(spec.id, incoming, { backupPath });
        return v;
      });
      if (!verdict.accept) {
        log(`kept the local ${label} (custody copy ${verdict.reason})`);
        continue;
      }
      log(`seeded ${label} from custody (${verdict.reason})`);
    } catch (err) {
      log(`seed ${label} from custody failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * The NAMED accounts' secrets, from custody
 * `agents/<agent>/accounts/<this machine>/<id>/<file>` into the account store's
 * `credentials/<agent>/<id>.json` — newest-wins, exactly like the default login
 * above, so a box's refreshed account login is never replaced by an older
 * copy. The rows are the store's own: on a remote hub, the accounts PCs
 * imported (`POST /api/v1/accounts/import`, llm-accounts Phase 9), whose
 * logins the import and the relay mirror under this hub's machine id.
 */
async function seedAccountSecretsFromCustody(
  custody: Pick<FsCustodyStore, 'get' | 'list'>,
  log: (l: string) => void,
  stateDir: string,
  machine: string | undefined,
): Promise<void> {
  for (const spec of AGENT_SYNC_SPECS) {
    const cred = spec.credential;
    if (!cred) continue;
    // Only THIS machine's accounts: the store is per machine, and another PC's
    // `work` is not this one's (Phase 5 custody design).
    if (!machine) continue;
    let entries: { path: string }[];
    try {
      entries = await custody.list(`agents/${spec.id}/${ACCOUNTS_CUSTODY_SEGMENT}/${machine}`);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const parts = entry.path.split('/');
      // agents / <agent> / accounts / <machine> / <id> / <file…> — a plugin's
      // `boxRelPath` may itself hold a `/`, so the file is the whole tail.
      const id = parts[4];
      if (
        parts.length < 6 ||
        parts[3] !== machine ||
        parts.slice(5).join('/') !== cred.boxRelPath ||
        !id
      ) {
        continue;
      }
      if (accountIdProblem(id) !== null || isDefaultAccount(id)) continue;
      const label = `${spec.id} account '${id}'`;
      try {
        const found = await custody.get(entry.path);
        if (!found) continue;
        const incoming = found.data.toString('utf8');
        const backupPath = accountSecretPath(spec, id, stateDir)!;
        await mkdir(dirname(backupPath), { recursive: true, mode: 0o700 });
        // Same credential lock and gate as the default above, with the accounts
        // lock inside it (the order the account import takes them in), so an
        // `accounts rm` cannot land between the row check and the write.
        const verdict = await withFileLock(backupPath, () =>
          withAccountsLock(
            async () => {
              // Only an account this machine's store still has: a secret for a
              // removed account (`accounts rm` just ran) must not come back.
              const row = findAccount(
                await readAccounts({ path: join(stateDir, 'accounts.json'), stateDir }),
                spec.id,
                id,
              );
              if (!row) return { accept: false, reason: 'no such account in this store' };
              const existing = await readCredentialBackup(spec.id, { backupPath });
              // A pasted token has no expiry to order by: the latest push wins. A
              // login gets the same newest-wins gate as the default above.
              const v = decodePastedSecret(incoming)
                ? existing === incoming
                  ? { accept: false, reason: 'unchanged' }
                  : { accept: true, reason: 'pasted secret changed' }
                : shouldAcceptCredentialUpdate(spec.id, incoming, existing);
              if (v.accept) await writeCredentialBackup(spec.id, incoming, { backupPath });
              return v;
            },
            { path: join(stateDir, 'accounts.json') },
          ),
        );
        if (!verdict.accept) {
          log(`kept the local ${label} credentials (custody copy ${verdict.reason})`);
          continue;
        }
        log(`seeded ${label} credentials from custody (${verdict.reason})`);
      } catch (err) {
        log(
          `seed ${label} from custody failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
}

/** A provider whose box seeds the default login from a docker config volume too. */
function isDockerShaped(provider: string | undefined): boolean {
  if (!provider) return false;
  const { name } = parseProviderSpec(provider);
  return name === 'docker' || name === 'remote-docker';
}

/**
 * The named accounts of a worker create, as hub ids (Phase 9 Selection): the
 * client's names, else this hub's global `<agent>.account`, else `default`.
 * Throws the reason when one cannot be seeded.
 */
export async function resolveWorkerAccounts(o: {
  agentId: string | undefined;
  names: Readonly<Record<string, string>> | undefined;
  borrowCredentials: readonly string[];
  requesterMachine: string | undefined;
  /**
   * The hub starts the agent itself (a prompt, or a web create): a box on
   * `default` with no hub login would fail its first turn, so it is refused.
   * A cold create (the PC attaches) may still sign in inside the box.
   */
  startsSession?: boolean;
  /** The create's provider spec (`hetzner`, `docker:<host>`, …). */
  provider?: string;
  /** Where a "no default login, cannot tell" warning goes. */
  log?: (line: string) => void;
}): Promise<Record<string, string>> {
  const lenders = agentSourceIds(o.borrowCredentials);
  const agents = o.agentId ? [o.agentId, ...lenders] : lenders;
  if (agents.length === 0) return {};
  const cfg = await loadEffectiveConfig(homedir()).catch(() => null);
  const hubDefaults: Record<string, string | undefined> = {};
  for (const [agent, d] of Object.entries(
    accountDefaults(
      agents,
      cfg
        ? { layers: { ...cfg.layers, project: { ...cfg.layers.project, values: {} } } }
        : undefined,
    ),
  )) {
    if (d.global) hubDefaults[agent] = d.global;
  }
  // A box that takes its model auth from an env key needs no login of its own.
  const envAuth = o.borrowCredentials.some((id) => id.startsWith('env:'));
  const checkDefault = o.startsSession === true && !envAuth;
  return resolveHubCreateAccounts({
    agents,
    ...(o.names ? { names: o.names } : {}),
    loginOnly: lenders,
    ...(o.requesterMachine ? { requesterMachine: o.requesterMachine } : {}),
    hubDefaults,
    imports: await createAccountImporter({ machineId: () => tryGetMachineId() }).readImports(),
    ...(checkDefault
      ? {
          // Every source a create seeds the default login from that this hub
          // can read: the backup and the agent's own host login file.
          defaultLogin: async (agent: string) =>
            (await resolveHostCredentialFile(agent).catch(() => null))?.text ?? null,
          // A docker-shaped box also falls back to the agent's config volume,
          // which cannot be read from here: warn instead of refusing.
          ...(isDockerShaped(o.provider)
            ? { warnNoDefaultLogin: (m: string) => (o.log ?? (() => {}))(`warning: ${m}`) }
            : {}),
        }
      : {}),
  });
}

/**
 * Mirror a just-created box's minted SSH key material into custody
 * `boxes/<sandboxId>/ssh/` so phase 4's `hub pull` can fetch it. Keyed by the
 * provider sandbox id (NOT the box id) because that is the id the on-disk ssh
 * dir and the `hub pull` destination use, so a download lands the bytes at the
 * exact path attach/cp read. Only the VPS backends (hetzner / digitalocean) mint
 * a per-box keypair — `boxSshDirForProvider` returns `null` for the SDK backends
 * (e2b / vercel), so this is a no-op for them. It also fixes the phase-3 bug
 * where hetzner's un-namespaced dir was read with a namespace, mirroring nothing.
 */
async function mirrorBoxSshToCustody(
  custody: FsCustodyStore,
  provider: string,
  sandboxId: string | undefined,
  log: (l: string) => void,
): Promise<void> {
  if (!sandboxId) return;
  const sshDir = boxSshDirForProvider(provider, sandboxId);
  if (!sshDir) return;
  try {
    const files = await readdir(sshDir, { withFileTypes: true }).catch(() => []);
    const { readFile } = await import('node:fs/promises');
    for (const f of files) {
      if (!f.isFile()) continue;
      const data = await readFile(join(sshDir, f.name));
      await custody.put(`boxes/${sandboxId}/ssh/${f.name}`, data);
    }
    if (files.length > 0) log(`mirrored ${provider} box ${sandboxId} ssh keys to custody`);
  } catch (err) {
    log(`ssh-mirror ${sandboxId} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The URL the create worker clones `repoUrl` from (see `leaseRemoteUrl`). A repo
 * whose owner has a hub GitHub account clones through that account (the
 * credential helper, pinned by `cloneRepoWithLfs`), whether or not an App is
 * configured. Accounts are only active in `hub.gitAuth=gh` mode, so an `app`
 * hub always leases from its App. Otherwise unchanged: the App when one is
 * configured, else plain HTTPS through the credential helper.
 */
export async function hubCloneUrl(
  repoUrl: string,
  deps: {
    appConfig?: () => GitHubAppConfig | null;
    leaseToken?: (cfg: GitHubAppConfig, owner: string, repo: string) => Promise<string>;
  } = {},
): Promise<string> {
  // A hub with a credential resolver checks that it can reach the repo at all
  // (App installation, account, or the default on a hub without users) and
  // hands the token to the clone through its env, never the URL.
  const resolver = activeGitHubCredentials();
  if (resolver) {
    await resolver.reach(repoUrl);
    return toHttpsUrl(repoUrl);
  }
  if (gitAccountForRemote(repoUrl)) return toHttpsUrl(repoUrl);
  const appCfg = (deps.appConfig ?? loadGitHubAppConfig)();
  if (!appCfg) return toHttpsUrl(repoUrl);
  const { path } = parseGitRemote(repoUrl);
  const [owner, repo] = path.replace(/\.git$/, '').split('/');
  if (!owner || !repo) throw new Error(`cannot derive owner/repo from ${repoUrl}`);
  const lease =
    deps.leaseToken ??
    (async (cfg: GitHubAppConfig, o: string, r: string) =>
      (await new GitHubAppLeaser(cfg).leaseRepoToken(o, r)).token);
  return toAuthedHttpsUrl(repoUrl, await lease(appCfg, owner, repo));
}

export interface HubWorkerOptions {
  store: Store;
  log: (line: string) => void;
  /** Public hub URL a created box registers against (control-plane topology). */
  publicUrl?: string;
  /**
   * How THIS hub authenticates git for the boxes it builds (`hub.gitAuth`).
   * Its own config, never the client's — the client's hub is a different
   * machine with a different App.
   */
  gitAuth?: 'gh' | 'app';
  /** Admin PC egress CIDR added to a hetzner box's firewall (dual-IP reach). */
  adminCidr?: string;
  /** Poll cadence. Default 5s. */
  intervalMs?: number;
  /**
   * Test seam: return a fake box id instead of touching a real cloud, so the
   * in-box docker smoke can drive the queue end-to-end offline. On when
   * `AGENTBOX_HUB_WORKER_MOCK=1`.
   */
  mockCreate?: boolean;
  /** The multi-repo project records (tests); default: the hub's own store. */
  multiRepoStore?: MultiRepoStore;
  /**
   * The hub's approvals mailbox: a committed `repos:` naming a repo the
   * organization does not have yet asks there. Absent: such a create fails.
   */
  prompts?: PendingPrompts;
  /** How long that approval waits before it counts as denied. Default 15 minutes. */
  repoApprovalTimeoutMs?: number;
  /**
   * Called when the running job starts waiting for that approval, so the
   * worker loop parks it and goes on with the queue (startHubWorker).
   */
  onApprovalWait?: () => void;
  /** The approval ids jobs are waiting on, so a stopping worker can deny them. */
  openApprovals?: Set<string>;
}

const REPO_APPROVAL_TIMEOUT_MS = 15 * 60_000;

/**
 * Ask the approvals queue to clone the `urls` a repo's committed agentbox.yaml
 * names (multi-repo plan §4.1). The job has no box yet, so the approval is
 * keyed by the job id (the id the hub later promotes to the box id) and
 * carries the job's organization. Unanswered by the deadline: denied.
 */
export async function askRepoApproval(
  prompts: PendingPrompts,
  args: {
    jobId: string;
    repoUrl: string;
    urls: readonly string[];
    organizationId?: string;
    timeoutMs?: number;
    log: (line: string) => void;
    /** Called once the approval is up and the job starts waiting on it. */
    onWait?: () => void;
    /** Holds the id while it is open (see denyOpenApprovals). */
    open?: Set<string>;
  },
): Promise<boolean> {
  const id = randomUUID();
  args.open?.add(id);
  const list = args.urls.join(', ');
  const settled = prompts.add(
    args.jobId,
    {
      id,
      kind: 'confirm',
      message: `Clone ${String(args.urls.length)} repo(s) that ${args.repoUrl}'s agentbox.yaml adds to the box?`,
      detail: `repos: ${list}`,
      defaultAnswer: 'n',
      context: { command: 'create', argv: [...args.urls] },
    },
    args.organizationId ? { organizationId: args.organizationId } : {},
  );
  args.log(
    `waiting for approval ${id}: ${args.repoUrl}'s agentbox.yaml adds ${list} (answer in the web UI, the tray, or \`agentbox agent approve ${id}\`)`,
  );
  args.onWait?.();
  const timeoutMs = args.timeoutMs ?? REPO_APPROVAL_TIMEOUT_MS;
  const timer = setTimeout(() => {
    if (prompts.resolve(id, 'n', true)) args.log(`approval ${id} expired`);
  }, timeoutMs);
  timer.unref?.();
  try {
    const r = await settled;
    return r.answer === 'y' && r.cancelled !== true;
  } finally {
    clearTimeout(timer);
    args.open?.delete(id);
  }
}

/**
 * Deny every approval a job of this worker still waits on. The approval lives
 * only in this process, so a job parked on one would otherwise stay `running`
 * after a restart; denied, it fails now, naming its URLs.
 */
export function denyOpenApprovals(
  prompts: PendingPrompts | undefined,
  open: Set<string>,
  log: (line: string) => void,
): void {
  if (!prompts) return;
  for (const id of [...open]) {
    if (prompts.resolve(id, 'n', true)) log(`worker: approval ${id} denied: the hub is stopping`);
  }
}

/**
 * Overlay a project's custody seed material onto a fresh clone: the untracked
 * files and env/secrets a PC pushed, which no clone can carry.
 *
 * Conflict rule: **the clone wins**. A file that was untracked when the seed was
 * captured but has since been committed exists in both; the repo's version is
 * the current truth, and restoring a months-old copy over it would silently
 * revert work. Extraction uses `tar --keep-old-files` so existing paths are left
 * alone, and env files are only written where nothing is already there.
 *
 * We read the custody store directly rather than over HTTP — the hub IS the
 * custody host.
 */
async function applySeedFromCustody(
  custody: FsCustodyStore,
  repoUrl: string,
  dest: string,
  log: (l: string) => void,
  repoKey?: string,
  carryStageDir = `${dest}.carry`,
  tenant?: TenantScope,
): Promise<{
  files: number;
  capturedAt?: string;
  repoHeadSha?: string;
  carry?: MaterializedCarryEntry[];
} | null> {
  // The hub IS the custody host, so it reads the store directly rather than
  // over HTTP. The overlay itself is shared with the laptop worker. `carry:`
  // payloads land BESIDE the checkout, not inside it: a carry entry's
  // destination is an arbitrary in-box path, so the provider copies them from
  // there rather than the workspace overlaying them. Removed with the clone.
  return applyProjectSeedForRepo({
    repoUrl,
    repoKeys: [repoKey],
    // Filed under the job's organization (the default one keeps `projects/<slug>`).
    get: async (slug, rel) =>
      (
        await custody.get(
          custodyStoragePath(`projects/${slug}/seed/${rel}`, {
            userId: null,
            organizationId: (tenant ?? DEFAULT_TENANT_SCOPE).organizationId,
          }),
        )
      )?.data ?? null,
    dest,
    carryStageDir,
    log,
  });
}

// `hydratePreparedFromCustody` now lives in ./prepared-hydrate.js so the
// settings/freshness path (app/(system)/lib/provider-freshness.ts) can reuse the exact adoption logic.

export interface HubWorkerHandle {
  stop: () => Promise<void>;
}

/**
 * Per-job logger: the worker-wide log (so the container log still shows progress)
 * plus an append to `~/.agentbox/logs/queue-<jobId>.log`. The web UI's create modal
 * streams that file — it is the only progress a hub-driven create surfaces, and
 * without it the modal sits blank for the minutes a cloud create takes.
 * Synchronous writes: `log` is a fire-and-forget callback with no way to await.
 */
function makeJobLogger(log: (line: string) => void): (jobId: string) => (line: string) => void {
  return (jobId) => (line) => {
    log(`[${jobId.slice(0, 8)}] ${line}`);
    try {
      mkdirSync(QUEUE_LOGS_DIR, { recursive: true });
      appendFileSync(queueLogPath(jobId), `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* the log file is a convenience; never fail a create over it */
    }
  };
}

/**
 * A free-text name as a box name basis: lowercase letters, digits and single
 * dashes, at most 40 characters. Null when nothing is left.
 */
export function boxNameSlug(name: string): string | null {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug || null;
}

/** Whose custody login a job's box is seeded from (the job's owner, on a hub with users). */
async function seedOwnerOf(owner: BoxOwnerStamp | undefined): Promise<SeedOwner> {
  const firstOwner = await custodyFirstOwner();
  return { ownerUserId: owner?.ownerUserId ?? null, firstOwner };
}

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
  seedOwner: SeedOwner;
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
  const owner = seedSlotUser(o.seedOwner);
  if (owner === null || owner === o.seedOwner.firstOwner) return null;
  const file = await readAccounts(o.store);
  const choices = await personalChoices(owner);
  const ownerName = async () =>
    (await userNames([owner]).catch(() => new Map<string, string>())).get(owner) ?? owner;
  const out: Record<string, string> = {};
  for (const agent of o.agents) {
    const spec = AGENT_SYNC_SPECS.find((s2) => s2.id === agent);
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
  seedOwner: SeedOwner,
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

/** Build the worker's `CreateBoxFn` (exported for the offline smoke/tests). */
export function makeHubCreateBox(opts: HubWorkerOptions): CreateBoxFn {
  const { log } = opts;
  const custody = new FsCustodyStore();

  if (opts.mockCreate) {
    // Offline path: skip lease/clone/provider entirely, return a synthetic id.
    return async (request, jobId) => {
      // The account resolution still runs, so the offline smoke fails a job on
      // an account this hub cannot seed exactly as a real create does.
      const accounts = await resolveWorkerAccounts({
        agentId: request.agent ? resolveCreateAgentSpec(request.agent)?.id : undefined,
        names: request.opts?.accounts,
        borrowCredentials: request.opts?.borrowCredentials ?? [],
        requesterMachine: request.requester?.machineId,
        startsSession: Boolean(request.prompt) || request.startAgent === true,
        provider: request.provider,
        log,
      });
      const named = Object.entries(accounts)
        .map(([a, id]) => `${a}=${id}`)
        .join(', ');
      log(
        `[mock] created box for job ${jobId} (${request.provider} ${request.repoUrl})${named ? ` accounts: ${named}` : ''}`,
      );
      return { boxId: `mock-${jobId.slice(0, 8)}` };
    };
  }

  const extraInboundCidrs = opts.adminCidr ? [opts.adminCidr] : undefined;
  const multiRepoStore = opts.multiRepoStore ?? createMultiRepoStore();

  return makeControlPlaneCreateBox({
    // Before the lease and the clone: a box whose account this hub cannot seed
    // fails here at no cost. The logins are seeded from custody first, so a
    // default login pushed since the last create counts.
    preflight: async (request, job) => {
      const seedOwner = await seedOwnerOf(job?.owner);
      await seedHostBackupsFromCustody(custody, log, undefined, undefined, seedOwner);
      const agentId = request.agent ? resolveCreateAgentSpec(request.agent)?.id : undefined;
      // A box of anyone but the first owner runs on that person's accounts.
      const owned = await resolveOwnerWorkerAccounts({
        agents: [
          ...(agentId ? [agentId] : []),
          ...agentSourceIds(request.opts?.borrowCredentials ?? []),
        ],
        names: request.opts?.accounts,
        seedOwner,
        startsSession: Boolean(request.prompt) || request.startAgent === true,
        envAuth: (request.opts?.borrowCredentials ?? []).some((id) => id.startsWith('env:')),
      });
      if (owned) return owned;
      const accounts = await resolveWorkerAccounts({
        agentId,
        names: request.opts?.accounts,
        borrowCredentials: request.opts?.borrowCredentials ?? [],
        requesterMachine: request.requester?.machineId,
        startsSession: Boolean(request.prompt) || request.startAgent === true,
        provider: request.provider,
        log,
      });
      return firstOwnersOwnAccounts(accounts, seedOwner);
    },
    /**
     * Resolve a clone URL the worker can authenticate with.
     *
     * Resolved PER JOB, not at construction. This used to `throw` here when no
     * GitHub App was configured — but `startHubWorker` builds this eagerly at
     * boot, so a hub without an App died before it could serve the UI you'd use
     * to configure one. In `hub.gitAuth=gh` mode that's the normal day-one
     * state. Now a missing credential fails one job with an actionable message
     * and the queue keeps draining.
     *
     * With no App, hand back the URL over HTTPS: the hub authenticates via
     * git's credential helper (`gh auth setup-git` + `GH_TOKEN`), the same way
     * it authenticates the pushes it makes on a box's behalf. Normalizing the
     * scheme is load-bearing, not cosmetic — a `git@github.com:` origin (what
     * the PC registered, because that is how the user cloned it) would take the
     * ssh transport, which has no key and no `known_hosts` here and so dies at
     * host-key verification before the helper is ever consulted.
     */
    leaseRemoteUrl: (repoUrl) => hubCloneUrl(repoUrl),
    // The third argument is what `origin` is scrubbed back to once the leased
    // token has been used, and it becomes the box's registered `originUrl` —
    // which on a control box IS the push target (`host-actions.ts` trusts only
    // the registered origin when there is no host checkout). Leave it on HTTPS
    // for the same reason the clone URL is: the hub can authenticate that, and
    // cannot authenticate ssh.
    cloneRepo: async (authedUrl, repoUrl, dest, branch) => {
      const resolver = activeGitHubCredentials();
      const credEnv = resolver ? (await resolver.gitEnv(process.env, repoUrl)).env : null;
      const run: typeof runGit = credEnv
        ? (args, env, timeoutMs) => runGit(args, { ...stringEnv(credEnv), ...env }, timeoutMs)
        : runGit;
      await cloneRepoWithLfs(run, authedUrl, toHttpsUrl(repoUrl), dest, branch, log);
    },
    createBox: async ({
      preflight,
      workspacePath,
      name,
      repoUrl,
      repoKey,
      requester,
      projectSubdir,
      repos,
      projectId,
      projectSubset,
      carry,
      provider,
      tenant,
      owner,
      agent,
      prompt,
      agentArgs,
      startAgent,
      opts: createOpts,
      onLog,
      onStep,
    }) => {
      // A `docker:<alias>` / `remote-docker:<alias>` request names an engine, not
      // a provider: the provider is remote-docker and the alias is threaded to it
      // as a provider option (the CLI does the same, via buildProviderOptions).
      const { name: providerName, remoteHost } = parseProviderSpec(provider);
      if (!isRuntimeProviderName(providerName)) throw new Error(`unknown provider ${provider}`);
      // Host folders of the PC that sent them; nothing this machine can seed from.
      if ((createOpts as { localRepos?: unknown } | undefined)?.localRepos) {
        throw new Error(
          'a box with several repos (--repo / repos:) cannot be built on a control box yet; create it on your PC with --local',
        );
      }
      if (remoteHost) {
        const rd = await import('@agentbox/sandbox-remote-docker');
        if (!rd.getHostAlias(remoteHost)) {
          throw new Error(
            `unknown remote-docker host '${remoteHost}' on this hub — share it from the machine that owns it (\`agentbox remote-docker share ${remoteHost}\`)`,
          );
        }
      }
      // Resolved BEFORE the provider is loaded, so an unknown agent fails the
      // job here rather than after a box has been built for it.
      const agentSpec = resolveCreateAgentSpec(agent);
      // The checkpoint, keyed by the repo this box is built from (+ the project's
      // folder in it), never by the throwaway clone: docs/hub-checkpoints-plan.md.
      // Also before the provider loads, so an explicit `--snapshot` this hub does
      // not have fails the job before anything is provisioned. An origin with no
      // repo identity keeps the old path-keyed lookup.
      // A multi-repo project's boxes are keyed by the project and the job's
      // repo set (`project:<id>/<set>`), never by their primary repo: a box of
      // api alone and one of api + web are different trees, and an edit to the
      // project's list starts a new set. Both come from the job, fixed when it
      // was queued; the record (read in the job's organization) gives the name.
      const project = projectId
        ? await multiRepoStore.get(projectId, tenant ?? ALL_ORGANIZATIONS)
        : null;
      if (projectId && !project) throw new Error(`project not found: ${projectId}`);
      // A one-off set of repos is keyed by the set, never by its primary: a
      // folder of clones and a single-repo tree must not share checkpoints.
      const jobOrg = tenant?.organizationId;
      const scopeInfo =
        project && repos?.length
          ? projectScopeInfo(project, repos, projectSubset === true)
          : repos?.length
            ? repoSetScopeInfo(repos, jobOrg)
            : repoScopeInfo(repoUrl, projectSubdir);
      let checkpoint: { ref?: string; required: boolean; scope?: string } = {
        ...(createOpts?.snapshot ? { ref: createOpts.snapshot } : {}),
        required: false,
      };
      const warnings: string[] = [];
      if (scopeInfo) {
        await rememberRepoScope(scopeInfo).catch(() => {});
        const resolved = await resolveWorkerCheckpoint({
          info: scopeInfo,
          provider: providerName,
          ...(createOpts?.snapshot ? { snapshot: createOpts.snapshot } : {}),
          ...(createOpts?.snapshotSource ? { snapshotSource: createOpts.snapshotSource } : {}),
          adopt: {
            findBox: async (id) => (await readState()).boxes.find((b) => b.id === id) ?? null,
            backends: [providerName],
            onError: log,
          },
        });
        if (!resolved.ok) throw new Error(resolved.error);
        checkpoint = {
          ...(resolved.ref ? { ref: resolved.ref } : {}),
          required: resolved.required,
          scope: scopeInfo.scope,
        };
        if (resolved.ref) {
          log(
            `checkpoint: ${resolved.ref} (${resolved.source === 'hub-default' ? "this hub's default" : resolved.source === 'flag' ? '--snapshot' : 'the project default'} for ${repoScopeLabel(scopeInfo)})`,
          );
        }
        for (const w of resolved.warnings) {
          log(`warning: ${w}`);
          warnings.push(w);
        }
      }
      const mod = await loadProviderModuleByName(providerName);
      if (mod.ensureCredentials) await mod.ensureCredentials();
      // Seed agent creds from custody just before create, so provider.create's
      // seed step reads a logged-in host backup.
      // The logins were seeded from custody and the accounts resolved against
      // THIS hub's store (the logins and keys PCs imported into it; Phase 9)
      // by the preflight, before the lease and the clone: a name the hub cannot
      // seed failed the job there. A caller without one (a test) does it here.
      let accounts = preflight as Record<string, string> | undefined;
      if (!accounts) {
        const seedOwner = await seedOwnerOf(owner);
        await seedHostBackupsFromCustody(custody, log, undefined, undefined, seedOwner);
        accounts =
          (await resolveOwnerWorkerAccounts({
            agents: [
              ...(agentSpec?.id ? [agentSpec.id] : []),
              ...agentSourceIds(createOpts?.borrowCredentials ?? []),
            ],
            names: createOpts?.accounts,
            seedOwner,
            startsSession: Boolean(prompt) || startAgent === true,
            envAuth: (createOpts?.borrowCredentials ?? []).some((id) => id.startsWith('env:')),
          })) ??
          (await firstOwnersOwnAccounts(
            await resolveWorkerAccounts({
              agentId: agentSpec?.id,
              names: createOpts?.accounts,
              borrowCredentials: createOpts?.borrowCredentials ?? [],
              requesterMachine: requester?.machineId,
              startsSession: Boolean(prompt) || startAgent === true,
              provider,
              log,
            }),
            seedOwner,
          ));
      }
      if (Object.keys(accounts).length > 0) {
        log(
          `accounts: ${Object.entries(accounts)
            .map(([a, id]) => `${a}=${id}`)
            .join(', ')}`,
        );
      }
      // Likewise the base image: the deploy seeds `prepared/<provider>.json`
      // into custody, but the provider's baked-or-not gate only reads local
      // prepared-state — so without this a fresh control box refuses to create.
      await hydratePreparedFromCustody(custody, providerName, mod.provider, log);
      // `workspacePath` is the per-job clone deleted on the way out, so leaving
      // the provider to derive a default name from it produces
      // `agentbox-hub-worker-<uuid>-<id>` — a box named after a directory that no
      // longer exists, telling nobody which project it is. Name it after the repo.
      // A project's name is free text ("My Shop"); the basis becomes a branch
      // and a provider resource name, so only its slug is used.
      const nameBasis =
        (project ? boxNameSlug(project.name) : null) ?? boxNameBasisFromOriginUrl(repoUrl);
      const primaryRepo = repos?.find((r) => r.primary)?.path;
      const created = await mod.provider.create({
        workspacePath,
        name,
        ...(nameBasis ? { nameBasis } : {}),
        // The requester's key, so the box registers under the scope its seed
        // and cp cache were filed in (this hub cannot expand the PC's aliases).
        ...(repoKey ? { repoKey } : {}),
        ...(requester ? { requester } : {}),
        // The project the box belongs to, registered with it, and the repo of
        // a folder of clones that is its primary.
        ...(projectId ? { projectId } : {}),
        ...(primaryRepo ? { primaryRepo } : {}),
        // Approved `carry:` entries, staged from custody beside the clone. The
        // provider's own applyCarry takes it from here — placeholder rendering
        // included, now with a real box context — so a hub-built box gets the
        // same files a locally-built one would.
        ...(carry?.length ? { carry: carry as ResolvedCarryEntry[] } : {}),
        projectRoot: workspacePath,
        // Registered on the plane so an adopting PC relaunches the right agent.
        agent: agentSpec?.id,
        // `agents` too, as every other create path passes it: the record's
        // `agents` is what the hub re-registers the box with (rehydrate,
        // start) and what its Box payload hands `hub adopt`. Without it a
        // hub-built openclaw box lost its gateway on the first hub restart.
        agents: agentSpec ? [agentSpec.id] : [],
        // Register the box on THIS hub (control-plane topology) so the phone UI
        // sees it and approvals route back here.
        controlPlaneUrl: opts.publicUrl,
        // Box-shaping flags the CLI resolved. Applied so a control-box create
        // honors them instead of silently building with defaults — the machine
        // that asked is the only one with the project's config, so anything
        // missing here is the provider's default, not the project's choice.
        ...(checkpoint.ref ? { checkpointRef: checkpoint.ref } : {}),
        ...(checkpoint.scope ? { checkpointScope: checkpoint.scope } : {}),
        ...(checkpoint.required ? { checkpointRequired: true } : {}),
        ...(createOpts?.useBranch ? { useBranch: createOpts.useBranch } : {}),
        ...(createOpts?.imageRegistry ? { imageRegistry: createOpts.imageRegistry } : {}),
        // This control box's own setting, never the client's: it names the
        // GitHub App that leases tokens HERE.
        hubGitAuth: opts.gitAuth,
        ...(createOpts?.image ? { image: createOpts.image } : {}),
        ...(createOpts?.withPlaywright !== undefined
          ? { withPlaywright: createOpts.withPlaywright }
          : {}),
        ...(createOpts?.withEnv !== undefined ? { withEnv: createOpts.withEnv } : {}),
        ...(createOpts?.vnc !== undefined ? { vnc: { enabled: createOpts.vnc } } : {}),
        ...(createOpts?.persistent !== undefined ? { persistent: createOpts.persistent } : {}),
        // `--skills` / `--skip-skills` / `--no-skills`: portable, so it travelled
        // here; without this the box registers with no selection and gets the
        // whole library.
        ...(createOpts?.skills ? { skills: createOpts.skills } : {}),
        // The job's organization: the box registers, and its record says so.
        ...(explicitTenant(tenant) ? { tenant } : {}),
        // Whose box it is and who asked: recorded and registered with the box.
        ...ownerStampOf(owner),
        ...(createOpts?.bundleDepth !== undefined ? { bundleDepth: createOpts.bundleDepth } : {}),
        ...(createOpts?.build ? { allowPull: false } : {}),
        ...(createOpts?.credentialSync !== undefined
          ? { credentialSync: createOpts.credentialSync }
          : {}),
        // Model-auth sources the CLI already resolved. Only the ids travelled;
        // the login itself was materialized above by seedHostBackupsFromCustody,
        // and `resolveHostCredentialFile` prefers that backup over this VPS's
        // own home — so the box gets the USER's login, not the control box's.
        ...(createOpts?.borrowCredentials?.length
          ? { borrowCredentials: createOpts.borrowCredentials }
          : {}),
        // The HUB's ids (a PC's own name for an account it imported is mapped).
        ...(Object.keys(accounts).length > 0 ? { accounts } : {}),
        // Resolved at enqueue against this hub's own address.
        ...(createOpts?.llmProxy ? { llmProxy: createOpts.llmProxy } : {}),
        // The box owner's identity on a hub with users (the create fails when
        // none resolves); otherwise the requester's, else this hub's default.
        // This machine's own git config is the hub's, not the user's, so it
        // only comes after both (the provider reads it when this is absent).
        ...(await (async () => {
          const gitIdentity = await boxCreateGitIdentity(
            createOpts?.gitIdentity,
            ownerStampOf(owner),
          );
          return gitIdentity ? { gitIdentity } : {};
        })()),
        // Everything provider-shaped comes from the machine that HAS the project
        // config; this box has neither the checkout nor
        // `~/.agentbox/projects/<hash>`, so resolving any of it here would only
        // ever yield the provider's default. The hub's own two keys go on top:
        // `extraInboundCidrs` opens a firewall and is never taken from a client.
        ...(() => {
          const fromClient = {
            ...(createOpts?.providerOptions ?? {}),
            ...(createOpts?.size ? { size: createOpts.size } : {}),
            ...(createOpts?.location ? { location: createOpts.location } : {}),
            ...(createOpts?.inbound ? { inbound: createOpts.inbound } : {}),
          };
          const providerOptions = {
            ...fromClient,
            ...(extraInboundCidrs ? { extraInboundCidrs } : {}),
            ...(remoteHost ? { remoteHost } : {}),
          };
          return Object.keys(providerOptions).length > 0 ? { providerOptions } : {};
        })(),
        onLog,
        ...(onStep ? { onStep } : {}),
      });
      await mirrorBoxSshToCustody(custody, providerName, created.record.cloud?.sandboxId, log);
      // A create that did not start from what was asked says so on the box too
      // (attached sessions show relay notices), not only in a job log.
      if (warnings.length > 0) {
        await setRelayNotice(
          created.record.id,
          'checkpoint',
          warnings.join(' '),
          30 * 60_000,
        ).catch(() => null);
      }
      const warned = warnings.length > 0 ? { warnings } : {};

      // Background `-i`: a seed prompt means run the agent fully on the control
      // box (create + start detached), so the laptop can be off from submit on.
      // A cold create (create --via-hub / foreground) has no prompt — the PC
      // attaches those. `startAgent` is the third case: a hub web-UI create, which
      // wants a live session but has no prompt to imply one. Creds were seeded
      // above (seedHostBackupsFromCustody), so the box is logged in; a
      // not-logged-in box surfaces as an actionable error from
      // verifyDetachedSession, which we return so the job fails WITH the box id
      // (box preserved for adopt/attach + re-login).
      // A SERVICE agent gets a box and a registered agent but NO session: its
      // daemon is ctl's job, run from units synthesized in-box off the
      // `agents.list` payload, so there is nothing to pre-start here.
      const boxAgent = createStartsSession(agentSpec) ? agentSpec?.id : undefined;
      const seedPrompt = prompt && prompt.length > 0 ? prompt : undefined;
      if (boxAgent && (seedPrompt || startAgent)) {
        onStep?.('agent-start');
        const kind: QueueAgentKind = toQueueKind(boxAgent);
        const extraArgs = resolveAgentLauncher(kind, agentSpec).buildArgs(
          seedPrompt ?? '',
          agentArgs ?? [],
        );
        log(
          `starting ${boxAgent} in ${created.record.name}${seedPrompt ? ' with the seed prompt' : ''}`,
        );
        try {
          await startDetachedCloudAgent({
            provider: mod.provider,
            box: created.record,
            binary: boxAgent,
            // The submitter's own `<agent>.sessionName`, when they set one: a
            // box whose session is named something else is a box their attach
            // cannot find.
            sessionName: createOpts?.sessionName?.trim() || boxAgent,
            extraArgs,
          });
          log(`${boxAgent} session is running in ${created.record.name}`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log(`agent start failed (box was created): ${msg}`);
          return { id: created.record.id, agentStartError: msg, ...warned };
        }
      }
      return { id: created.record.id, ...warned };
    },
    fetchSeedMaterial: (repoUrl, dest, repoKey, carryStageDir, tenant) =>
      applySeedFromCustody(custody, repoUrl, dest, log, repoKey, carryStageDir, tenant),
    // A committed `repos:` in the cloned primary (multi-repo plan §4.1): extras
    // the organization already has pass; any other URL asks the approvals queue.
    committedRepos: (dir, repoUrl) => readCommittedRepos(dir, repoUrl, (m) => log(`warning: ${m}`)),
    knownRepo: (url, tenant) =>
      isKnownRepo(url, {
        projects: () => multiRepoStore.list(tenant ?? DEFAULT_TENANT_SCOPE),
        boxes: () => opts.store.listBoxes(tenant ?? DEFAULT_TENANT_SCOPE),
      }),
    ...(opts.prompts
      ? {
          approveRepos: ({ jobId, repoUrl, urls, tenant, log: jobLog }) =>
            askRepoApproval(opts.prompts!, {
              jobId,
              repoUrl,
              urls,
              organizationId: (tenant ?? DEFAULT_TENANT_SCOPE).organizationId,
              ...(opts.repoApprovalTimeoutMs !== undefined
                ? { timeoutMs: opts.repoApprovalTimeoutMs }
                : {}),
              log: jobLog,
              // Releases the queue while this job waits for a human.
              ...(opts.onApprovalWait ? { onWait: opts.onApprovalWait } : {}),
              ...(opts.openApprovals ? { open: opts.openApprovals } : {}),
            }),
        }
      : {}),
    // The project's stored agentbox.yaml (multi-repo plan §4.4), read when the
    // job runs: an edit saved while it queued is the one the box gets.
    projectConfig: async (projectId, tenant) =>
      (await multiRepoStore.get(projectId, tenant ?? ALL_ORGANIZATIONS))?.config ?? null,
    tmpDir: (jobId) => join(tmpdir(), `${HUB_WORKER_CLONE_PREFIX}${jobId}`),
    cleanup: async (dir) => {
      // The carry staging dir is a sibling of the clone (see applySeedFromCustody),
      // so it needs its own sweep or an approved payload lingers in $TMPDIR.
      await rm(dir, { recursive: true, force: true });
      await rm(`${dir}.carry`, { recursive: true, force: true });
    },
    log,
    logFor: makeJobLogger(log),
  });
}

/**
 * `box.ready` / `box.failed` for a create job the worker just finished, in the
 * workspace the job's repo belongs to. The control box holds no checkout, so the
 * repo is the join; the job-scoped key keeps a re-reported completion to one row.
 *
 * Best-effort: a log miss must never change a job's status.
 */
export async function recordCreateJobRowTimeline(
  store: Store,
  id: string,
  status: 'done' | 'failed',
  result: CreateJobResult,
  filter?: TenantFilter,
): Promise<void> {
  try {
    const job = await store.getCreateJob?.(id, filter);
    if (!job) return;
    const ws = await timelineSink()
      .workspaceFor({ originUrl: job.request.repoUrl })
      .catch(() => null);
    const reg = result.boxId
      ? await store.getBox(result.boxId, ALL_ORGANIZATIONS).catch(() => undefined)
      : undefined;
    // The worker's own record of the box: `provider.create` ran on this machine.
    const record = result.boxId
      ? (await readState().catch(() => null))?.boxes.find((b) => b.id === result.boxId)
      : undefined;
    const durationMs = jobDurationMs({
      ...job,
      finishedAt: job.finishedAt ?? new Date().toISOString(),
    });
    // The provider the box landed on, else the request's, canonical either way
    // (a `docker` request with a remote host is remote-docker, as hub.create
    // records it).
    const remoteHostOpt = job.request.opts?.providerOptions?.['remoteHost'];
    const provider =
      record?.provider ??
      canonicalActivityProvider(
        job.request.provider,
        typeof remoteHostOpt === 'string' ? remoteHostOpt : undefined,
      );
    const ready = status === 'done';
    const name = reg?.name ?? job.request.name;
    const branch = reg?.worktrees?.[0]?.branch;
    // Every box, in a workspace or not; the timeline only the first.
    await recordActivity({
      id: `job:${id}:${ready ? 'ready' : 'failed'}`,
      type: ready ? 'box.ready' : 'box.failed',
      actor: 'hub',
      jobId: id,
      ...(job.tenant ? { tenant: job.tenant } : {}),
      ...(result.boxId ? { boxId: result.boxId } : {}),
      ...(name ? { boxName: name } : {}),
      ...(job.request.agent && job.request.agent !== 'none' ? { agent: job.request.agent } : {}),
      ...(branch ? { branch } : {}),
      provider,
      ...(job.request.repoUrl ? { repoUrl: job.request.repoUrl } : {}),
      ...(ws ? { workspaceId: ws.id } : {}),
      ...activityPlacement(
        provider,
        { size: job.request.opts?.size, location: job.request.opts?.location },
        record,
      ),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(result.steps?.length ? { steps: result.steps } : {}),
      ...(!ready && result.errorCategory ? { errorCategory: result.errorCategory } : {}),
    });
    if (!ws) return;
    await timelineSink().record(ws.id, {
      type: ready ? 'box.ready' : 'box.failed',
      actor: 'hub',
      key: `job:${id}:${ready ? 'ready' : 'failed'}`,
      ...(result.boxId ? { boxId: result.boxId } : {}),
      ...(name ? { boxName: name } : {}),
      ...(job.request.agent && job.request.agent !== 'none' ? { agent: job.request.agent } : {}),
      ...(branch ? { branch } : {}),
      ...(job.request.branch ? { base: job.request.branch } : {}),
      ...(!ready && result.error ? { text: result.error.slice(0, 500) } : {}),
    });
  } catch {
    /* best-effort */
  }
}

/**
 * The store the drain loop writes through: identical, except that completing a
 * create job also logs it. A proxy rather than a copy — a `Store` is a class
 * instance whose methods live on its prototype, and spreading one loses them.
 */
function storeWithCreateTimeline(store: Store): Store {
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop !== 'completeCreateJob') {
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      }
      const complete = target.completeCreateJob;
      if (!complete) return undefined;
      return async (
        id: string,
        status: 'done' | 'failed',
        result: CreateJobResult,
        filter?: TenantFilter,
      ): Promise<void> => {
        await complete.call(target, id, status, result, filter);
        if (status === 'done' && result.boxId) {
          await recordBoxReady(result.boxId).catch(() => {});
        }
        await recordCreateJobRowTimeline(target, id, status, result, filter);
      };
    },
  });
}

/** Start the resident worker loop. Returns a handle to stop it on shutdown. */
/**
 * Drain the create queue one job at a time, except that a job waiting for a
 * human (a committed `repos:` approval, up to 15 minutes) must not hold every
 * other create behind it: when the running job signals that wait
 * (`onApprovalWait`), it is parked and the next one is claimed. A parked job
 * finishes on its own once answered; shutdown denies its approval and waits
 * for it to fail (startHubWorker's stop).
 */
export function parkingDrainer(store: Store, workerId: string, log: (line: string) => void) {
  let release: (() => void) | null = null;
  const parked = new Set<Promise<unknown>>();
  return {
    parked,
    onApprovalWait: (): void => release?.(),
    async drain(createBox: CreateBoxFn, max = 10, stopped = () => false): Promise<number> {
      let processed = 0;
      while (processed < max && !stopped()) {
        const parkedSignal = new Promise<'parked'>((r) => {
          release = () => r('parked');
        });
        const run = drainOneCreateJob(store, createBox, workerId);
        const first = await Promise.race([run, parkedSignal]);
        release = null;
        if (first === 'parked') {
          const p: Promise<unknown> = run
            .then((id) => {
              if (id) log(`worker: parked create job ${id} finished`);
            })
            .catch((err: unknown) => {
              log(`worker: parked job error: ${err instanceof Error ? err.message : String(err)}`);
            })
            .finally(() => parked.delete(p));
          parked.add(p);
          log('worker: a create job is waiting for an approval; going on with the queue');
          processed++;
          continue;
        }
        if (!first) break;
        processed++;
      }
      return processed;
    },
  };
}

export function startHubWorker(opts: HubWorkerOptions): HubWorkerHandle {
  const { log } = opts;
  const store = storeWithCreateTimeline(opts.store);
  if (!store.claimNextCreateJob || !store.completeCreateJob) {
    log('worker: store has no create-job queue; not starting');
    return { stop: () => Promise.resolve() };
  }
  const workerId = `hub-${hostname()}`;
  const drainer = parkingDrainer(store, workerId, log);
  const openApprovals = new Set<string>();
  const createBox = makeHubCreateBox({
    ...opts,
    onApprovalWait: drainer.onApprovalWait,
    openApprovals,
  });
  const intervalMs = opts.intervalMs ?? 5000;
  let ticking = false;
  let stopped = false;
  let inFlight: Promise<void> = Promise.resolve();

  async function tick(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      const n = await drainer.drain(createBox, 10, () => stopped);
      if (n > 0) log(`worker: processed ${String(n)} create job(s)`);
    } catch (err) {
      log(`worker: tick error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      ticking = false;
    }
  }

  const timer = setInterval(() => {
    if (stopped) return;
    inFlight = tick();
  }, intervalMs);
  timer.unref();
  log(`worker: draining create jobs as ${workerId}`);

  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      denyOpenApprovals(opts.prompts, openApprovals, log);
      await inFlight.catch(() => {});
      // Again: a job of that last tick may have asked since.
      denyOpenApprovals(opts.prompts, openApprovals, log);
      await Promise.all([...drainer.parked]);
    },
  };
}
