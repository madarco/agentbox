/**
 * AgentBox hub — custom server (localhost / hetzner profile).
 *
 * Prepares Next.js programmatically, then starts the relay daemon and hands
 * Next's request handler in as `uiHandler`. The relay owns the single node:http
 * server on the hub port (default 8787); every relay route (/healthz, /admin/*,
 * /rpc, /events, …) matches first, and any other request falls through to Next.
 * One process, one port, serves both the UI and the relay.
 *
 * Run with tsx: `tsx server.ts` (dev) or `NODE_ENV=production tsx server.ts`
 * (after `next build`). The standalone/`agentbox hub` bin packaging is Phase 5.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import next from 'next';
import {
  BUILT_IN_DEFAULTS,
  isProviderKind,
  loadEffectiveConfig,
  tryGetMachineId,
} from '@agentbox/config';
import { ALL_ORGANIZATIONS, primaryAgent, type TenantScope } from '@agentbox/core';
import {
  makeStore,
  FsCustodyStore,
  type Store,
  type CustodyStore,
} from '@agentbox/relay/control-plane';
import { setCloudBackendLoader, startRelayDaemon } from '@agentbox/relay/daemon';
import { registerAllAgentModules, registerInstalledAgentModules } from '@agentbox/agent-modules';
import {
  controlPlaneDeployPath,
  readPreparedStateRaw,
  shortFingerprint,
  type ControlPlaneDeployRecord,
  type PreparedBaseSnapshot,
  AGENT_SYNC_SPECS,
  visibleAgentSpecs,
  BOX_IMAGE_REGISTRY,
  llmProxyListenerEnabled,
  readState,
  registryRefForSha,
  benchLabEnabled,
  listProviderDescriptors,
  readSecretsEnvValue,
  writeManagedSecrets,
  isDeployedHubProcess,
  isControlBoxProcess,
} from '@agentbox/sandbox-core';
import { createHubBackend } from './lib/hub-backend';
import { listProviderSandboxes } from './app/(system)/lib/prune';
import type { HubBackend } from './lib/boxes/backend-types';
import { HEARTBEAT_INTERVAL_MS } from './app/(workspaces)/lib/managers';
import { startManagerHeartbeats } from './lib/manager-heartbeat';
import { startPtyJanitor } from './lib/pty-janitor';
import { createLimitWatch, type OnLimit } from './app/(subscriptions)/lib/account-limit-watch';
import {
  askPrompt,
  askMcpApproval,
  configureManagerStoreFromConfig,
  configureTimelineSinkFromConfig,
  type RelayServerHandle,
  ensureActivityBackfill,
  isLocalRequest,
  openActivityLedger,
  resolveControlBox,
} from '@agentbox/relay';
import { startActivityPrSweep } from './app/(approvals)/lib/activity';
import { defaultGhExec } from './app/(workspaces)/lib/github-prs';
import { collectHostCarried } from './lib/host-carried';
import { collectAgentCatalog } from './lib/agent-catalog';
import {
  activateHubGitAccounts,
  configureHubGitCredentials,
  hubGitTokenHost,
  loadHubGitToken,
} from './lib/git-auth';
import { installHubGitHubCredentials } from './app/(user)/lib/github-service';
import { cloudBackendLoader } from './lib/provider-importers';
import {
  DEVICE_ID_HEADER,
  DEVICE_ORGANIZATION_HEADER,
  DEVICE_TEAM_HEADER,
  DEVICE_USER_HEADER,
  DEVICE_ROLE_HEADER,
  MCP_GRANT_HEADER,
  type McpGrantStamp,
  PEER_LOOPBACK_HEADER,
  SOURCE_IP_HEADER,
  sourceAddress,
} from './lib/peer';
import { createDeviceService, type DeviceService } from './app/(devices)/lib/devices';
import { createMcpGrantService, type McpGrantService } from './app/(mcp-clients)/lib/grants';
import { ACCESS_TOKEN_PREFIX as MCP_ACCESS_TOKEN_PREFIX } from './app/(mcp-clients)/lib/oauth';
import { stripGateHeaders } from './lib/request-scope';
import { borrowingAgentIds, subscriptionOf } from './app/(subscriptions)/lib/accounts';
import {
  createHistoryService,
  type BoxPlacement,
  type HistoryService,
} from './app/(history)/lib/history';
import { createMemoryService, type MemoryService } from './app/(history)/lib/history-memory';
import { createPerfService, type PerfService } from './app/(benchmarks)/lib/perf';
import { createPerfTurnsService, type PerfTurnsService } from './app/(benchmarks)/lib/perf-turns';
import { placementFromLedger, placementOfBox } from './app/(benchmarks)/lib/perf-placement';
import {
  createBenchShareService,
  fileBenchShareStore,
  type BenchShareConfig,
  type BenchSource,
  type BoxPlace,
} from './app/(benchmarks)/lib/bench-share';
import { createSessionMaterializer } from './app/(history)/lib/history-materialize';
import { hubRunsOnPc } from './app/(skills)/lib/skills-pc';
import {
  createLabService,
  type LabConfig,
  type LabScheduleConfig,
  type LabService,
} from './app/(benchmarks)/lib/bench-lab';
import { ensureLabProjectDir } from './lib/bench-lab-project';
import { createLabSender } from './app/(benchmarks)/lib/bench-lab-send';
import { pluginCell } from './app/(benchmarks)/lib/bench-lab-matrix';
import {
  createDockerMachine,
  engineClassFromFacts,
  type EngineClass,
} from './app/(benchmarks)/lib/docker-machine';
import {
  createMcpServer,
  MCP_BOX_INSTRUCTIONS,
  MCP_HUB_INSTRUCTIONS,
  MCP_INSTRUCTIONS,
  type McpHubScope,
} from './lib/mcp-server';
import { historyMcpTools } from './app/(history)/lib/mcp-history';
import { skillsMcpTools } from './app/(skills)/lib/mcp-skills';
import { boxesMcpTools } from './app/(boxes)/lib/mcp-boxes';
import { createSkillProposals } from './app/(skills)/lib/skill-proposals';
import { createMcpLive } from './app/(mcp)/lib/wire';
import { createHubMcpPcBackend } from './app/(mcp)/lib/mcp-pc-wiring';
import { handleScreenRequest, installScreenUpgrade } from './app/(boxes)/lib/screen-proxy';
import { historyBoxes } from './app/(history)/lib/history-boxes';
import {
  buildContribution,
  ContributionStore,
  createContributionPusher,
} from './app/(usage)/lib/usage-contrib';

const dev = process.env.NODE_ENV !== 'production';
const port = Number.parseInt(process.env.AGENTBOX_HUB_PORT ?? '8787', 10);
// Default bind is 0.0.0.0 so docker boxes reach the embedded relay via
// host.docker.internal (the localhost hub replaces the bare relay, which already
// binds wide). The bind host no longer implies the profile — the localhost hub
// binds wide yet stays the token gate — so the profile is defaulted independently.
const host = process.env.AGENTBOX_HUB_HOST ?? '0.0.0.0';

// Profile: localhost (lightweight token gate) unless explicitly set to hetzner/
// vercel (a control box; `hub setup`/`hub expose` write AGENTBOX_HUB_PROFILE=hetzner).
// Only the password profiles default AUTH=on — localhost is left unset so it can
// enter token mode (an explicit AGENTBOX_HUB_AUTH=off still disables all protection).
// `/admin/*` stays loopback-only by peer address regardless of bind host (the
// localhost hub sets no admin token → adminGateAllows fail-closes non-loopback).
process.env.AGENTBOX_HUB_PROFILE ??= 'localhost';
if (process.env.AGENTBOX_HUB_PROFILE !== 'localhost') process.env.AGENTBOX_HUB_AUTH ??= 'on';

/**
 * Pick the relay's persisted-state backend.
 *
 * - An explicit RELAY_STORE_URL / POSTGRES_URL always wins (`postgres://…`, a
 *   `sqlite:` URL, or a bare path).
 * - The control box (hetzner profile) otherwise defaults to SQLite at
 *   `~/.agentbox/hub/store.db` — one always-on process on a small VPS has no
 *   reason to run a database container, and its registry/approvals/queue must
 *   still survive a restart.
 * - localhost stays on the in-memory store (returns undefined): the laptop relay
 *   is one process whose real box state lives with the providers, and the
 *   daemon's loops read the in-memory registry directly.
 */
async function resolveStore(storeDbPath: string): Promise<Store | undefined> {
  const spec =
    process.env.RELAY_STORE_URL ??
    process.env.POSTGRES_URL ??
    (process.env.AGENTBOX_HUB_PROFILE === 'hetzner' ? `sqlite:${storeDbPath}` : undefined);
  if (!spec) return undefined;
  const store = makeStore(spec);
  await store.migrate?.();
  return store;
}

function bearerOf(header: string | undefined): string {
  const m = header ? /^Bearer\s+(.+)$/i.exec(header) : null;
  return m ? m[1]!.trim() : '';
}

/** The devices service in the relay's terms (it carries no hub types). */
function relayDeviceAuth(devices: DeviceService): {
  verify(
    token: string,
  ): { id: string; label: string; tenant: TenantScope; userId: string | null } | null;
  onRevoked(listener: (deviceId: string) => void): () => void;
  ownerOf(deviceId: string): string | null | undefined;
  devicesOf(userId: string): { id: string; label: string }[];
  labelOf(deviceId: string): string | undefined;
} {
  return {
    labelOf: (deviceId) =>
      devices.list().find((x) => x.id === deviceId && x.revokedAt === null)?.label,
    // A person's enrolled computers: where an owned box's host requests go
    // when the computer it was created on is not theirs (or there is none).
    devicesOf: (userId) =>
      devices
        .list()
        .filter((x) => x.userId === userId && x.revokedAt === null)
        .map((x) => ({ id: x.id, label: x.label })),
    // Whose computer it is, for routing an owned box's host requests.
    ownerOf: (deviceId) => {
      const d = devices.list().find((x) => x.id === deviceId && x.revokedAt === null);
      return d ? d.userId : undefined;
    },
    verify: (token) => {
      const d = devices.verifyToken(token);
      return d
        ? {
            id: d.id,
            label: d.label,
            tenant: { organizationId: d.organizationId, teamId: d.teamId },
            userId: d.userId,
          }
        : null;
    },
    onRevoked: (l) => devices.onRevoked(l),
  };
}

let boxesCache: { at: number; boxes: Awaited<ReturnType<typeof readState>>['boxes'] } | null = null;
async function cachedBoxes(): Promise<Awaited<ReturnType<typeof readState>>['boxes']> {
  if (!boxesCache || Date.now() - boxesCache.at > 5_000) {
    boxesCache = { at: Date.now(), boxes: (await readState()).boxes };
  }
  return boxesCache.boxes;
}

/**
 * The hub's first owner (`people.firstOwnerId`), cached for a minute: every new
 * session without a box owner asks. Always null on a hub without users.
 */
function cachedFirstOwner(hasUsers: boolean): () => Promise<string | null> {
  let hit: { at: number; id: string | null } | null = null;
  return async () => {
    if (!hasUsers) return null;
    if (hit && Date.now() - hit.at < 60_000) return hit.id;
    const { firstOwnerId } = await import('./app/(iam)/lib/people');
    hit = { at: Date.now(), id: await firstOwnerId() };
    return hit.id;
  };
}

/** Where a box ran: its record, else (a destroyed box) its create row in the activity ledger. */
async function placementOfBoxId(
  boxId: string,
  opts: { requireLedger?: boolean } = {},
): Promise<BoxPlacement | null> {
  const box = (await cachedBoxes()).find((b) => b.id === boxId);
  if (box) return placementOfBox(box);
  const ledger = globalThis.__AGENTBOX_HUB_ACTIVITY;
  if (!ledger) {
    if (opts.requireLedger) throw new Error('the activity ledger is not open');
    return null;
  }
  return placementFromLedger(ledger, boxId);
}

async function openHistoryService(
  dbPath: string,
  archiveDir: string,
  people: Pick<
    Parameters<typeof createHistoryService>[0],
    'ownerOf' | 'hostOwnerOf' | 'defaultUser'
  >,
): Promise<HistoryService> {
  const { openSqliteHistoryRepo } = await import('./lib/history-sqlite');
  const { fsHistoryArchive } = await import('./lib/history-archive-fs');
  const retentionDays = await loadEffectiveConfig(homedir())
    .then((c) => c.effective.history.retentionDays)
    .catch(() => 90);
  // One read: the repo's write cutoff and the re-parse window must agree.
  const perfDays = await perfRetentionDays();
  return createHistoryService({
    repo: await openSqliteHistoryRepo(dbPath, {
      borrowingAgents: borrowingAgentIds(),
      perfRetentionDays: perfDays,
    }),
    recentReparseDays: perfDays,
    archive: fsHistoryArchive(archiveDir),
    retentionDays: Math.max(1, retentionDays),
    // The subscription (`agent/account`) a session's agent ran on, from this
    // hub's box record (llm-accounts Phase 3); a borrowed login counts under
    // its lender (hub settings Phase 3a). Boxes known only from a Store registration get
    // none (backlog). The state is cached briefly: a backfill asks once per
    // session.
    accountOf: async (boxId, agent) => {
      const boxes = await cachedBoxes();
      const box = boxes.find((b) => b.id === boxId);
      return box ? subscriptionOf(box, agent) : null;
    },
    // Where a session's box ran (benchmark Phase 3). Without the ledger a
    // destroyed box cannot be told from an unknown one.
    placementOf: (boxId) => placementOfBoxId(boxId, { requireLedger: true }),
    ...people,
    log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
  });
}

async function perfRetentionDays(): Promise<number> {
  const days = await loadEffectiveConfig(homedir())
    .then((c) => c.effective.perf.retentionDays)
    .catch(() => 7);
  return Math.max(1, days);
}

/**
 * `bench.share` / `bench.endpoint` from the hub machine's GLOBAL config only: an
 * agentbox.yaml above $HOME must neither turn sending on nor redirect it.
 */
async function benchShareConfig(): Promise<BenchShareConfig> {
  const c = await loadEffectiveConfig(homedir());
  const g = c.layers.global.values.bench;
  return {
    share: g?.share === 'on' ? 'on' : 'off',
    ...(g?.endpoint ? { endpoint: g.endpoint } : {}),
  };
}

/** A box's placement and agent for the benchmark rows: its record, else its ledger create row. */
async function benchPlaceOf(boxId: string): Promise<BoxPlace | null> {
  const box = (await cachedBoxes()).find((b) => b.id === boxId);
  if (box) {
    const agent = primaryAgent(box);
    return { ...placementOfBox(box), ...(agent ? { agent } : {}) };
  }
  const ledger = globalThis.__AGENTBOX_HUB_ACTIVITY;
  if (!ledger) return null;
  const place = await placementFromLedger(ledger, boxId);
  if (!place) return null;
  const [row] = await ledger.list({
    boxId,
    types: ['box.ready', 'box.created'],
    order: 'desc',
    limit: 1,
  });
  return { ...place, ...(row?.agent ? { agent: row.agent } : {}) };
}

/** The anonymous benchmark sender (benchmark Phase 5); idle while bench.share is off. */
function openBenchShare(dbPath: string): void {
  let labRefsRepo: Promise<import('./app/(benchmarks)/lib/bench-lab').LabRepo> | null = null;
  let source: Promise<BenchSource | null> | null = null;
  const service = createBenchShareService({
    store: fileBenchShareStore(path.join(path.dirname(dbPath), 'bench-share.json')),
    source: () =>
      (source ??= import('./lib/bench-share-sqlite')
        .then((m) => m.openSqliteBenchSource(dbPath))
        .catch((e: unknown) => {
          source = null;
          throw e;
        })),
    ledger: () => globalThis.__AGENTBOX_HUB_ACTIVITY ?? null,
    placeOf: benchPlaceOf,
    dockerMachine: () => dockerMachine.machine(),
    remoteBoxes: async () =>
      (await cachedBoxes())
        .filter((b) => placementOfBox(b).provider === 'remote-docker' && b.cloud?.sandboxId)
        .map((b) => b.id),
    remoteEngine: remoteEngineOf,
    config: benchShareConfig,
    retentionDays: perfRetentionDays,
    // Lab boxes are our own synthetic runs, never user data. Read from the lab
    // tables directly, not through the lab service, which may be off: a failure
    // here fails the send rather than sending lab rows.
    exclude: async () => {
      labRefsRepo ??= import('./lib/bench-lab-sqlite').then((m) => m.openSqliteLabRepo(dbPath));
      try {
        return (await labRefsRepo).labRefs(ALL_ORGANIZATIONS);
      } catch (e) {
        labRefsRepo = null;
        throw e;
      }
    },
    log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
  });
  globalThis.__AGENTBOX_HUB_BENCH_SHARE = service;
  service.start();
}

async function openPerfService(dbPath: string): Promise<PerfService> {
  const { openSqlitePerfRepo } = await import('./lib/perf-sqlite');
  return createPerfService({
    repo: await openSqlitePerfRepo(dbPath),
    retentionDays: await perfRetentionDays(),
    // Where a box ran, for the Benchmarks ranking.
    placeOf: (boxId) => placementOfBoxId(boxId),
    log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
  });
}

async function openPerfTurnsService(dbPath: string): Promise<PerfTurnsService> {
  const { openSqlitePerfTurnsRepo } = await import('./lib/perf-turns-sqlite');
  return createPerfTurnsService({
    repo: await openSqlitePerfTurnsRepo(dbPath),
    retentionDays: await perfRetentionDays(),
    log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
  });
}

/**
 * `bench.lab.*` from the hub machine's GLOBAL config only, like `bench.share`:
 * an agentbox.yaml or project layer above $HOME must not turn on billed runs.
 * Unset keys take the built-in defaults, never another layer.
 */
async function benchLabSettings(): Promise<LabConfig & LabScheduleConfig> {
  const c = await loadEffectiveConfig(homedir());
  const g = c.layers.global.values.bench?.lab;
  const d = BUILT_IN_DEFAULTS.bench.lab;
  return {
    matrix: g?.matrix ?? d.matrix,
    concurrency: g?.concurrency ?? d.concurrency,
    perProvider: g?.perProvider ?? d.perProvider,
    retentionDays: g?.retentionDays ?? d.retentionDays,
    schedule: g?.schedule ?? d.schedule,
    at: g?.at ?? d.at,
    role: g?.role ?? d.role,
  };
}

/** The docker engine's machine label and this hub's lab role (docker-machine.ts). */
const dockerMachine = createDockerMachine();

/**
 * A remote-docker box's engine class (runtime, host), probed over its host's
 * SSH. Only the two enums are kept: the host's docker info and DMI vendor text
 * never leave this function.
 */
async function remoteEngineOf(boxId: string): Promise<EngineClass | null> {
  const box = (await cachedBoxes()).find((b) => b.id === boxId);
  const sandboxId = box?.cloud?.sandboxId;
  if (!sandboxId) return null;
  const { probeHostFacts } = await import('@agentbox/sandbox-remote-docker');
  const facts = await probeHostFacts(sandboxId);
  return facts ? engineClassFromFacts(facts) : null;
}

/** Lab benchmark runs (docs/bench-lab-plan.md, Phase 1); needs the backend. */
async function openBenchLab(
  dbPath: string,
  backend: HubBackend,
  perf: PerfService | undefined,
  perfTurns: PerfTurnsService | undefined,
): Promise<LabService> {
  const { openSqliteLabRepo } = await import('./lib/bench-lab-sqlite');
  const { listPrice } = await import('@agentbox/usage-view');
  const { resolveProviderDescriptor } = await import('@agentbox/sandbox-core');
  const labRoot = path.join(path.dirname(dbPath), 'bench-lab');
  // One registration at a time: the first run's cells start together, and the
  // folder's git init and the registry write must not race. Registered again on
  // every create (idempotent), so a lab project the user removed comes back.
  let registering: Promise<string> | null = null;
  const ensureProject = (): Promise<string> =>
    (registering ??= (async () => {
      const dir = await ensureLabProjectDir(labRoot);
      const r = await backend.addProject(dir);
      if (!r.ok) throw new Error(`lab project: ${r.error}`);
      return r.id;
    })().finally(() => {
      registering = null;
    }));
  // The lab measures its own boxes by id, whichever organization's they are.
  const turnRows = (boxId: string, sinceMs: number) =>
    perfTurns?.rows({
      sinceMs,
      untilMs: Date.now() + 60_000,
      boxId,
      tenant: ALL_ORGANIZATIONS,
    }) ?? {
      turns: [],
      errors: [],
    };
  const perfOf = (boxId: string, sinceMs = 0) =>
    perf?.read(
      boxId,
      Math.max(sinceMs, Date.now() - perf.retentionDays * 86_400_000),
      Date.now() + 60_000,
      ALL_ORGANIZATIONS,
    ) ?? null;
  const repo = await openSqliteLabRepo(dbPath);
  let source: Promise<BenchSource | null> | null = null;
  const sender = createLabSender({
    repo,
    source: () =>
      (source ??= import('./lib/bench-share-sqlite')
        .then((m) => m.openSqliteBenchSource(dbPath))
        .catch((e: unknown) => {
          source = null;
          throw e;
        })),
    ledger: () => globalThis.__AGENTBOX_HUB_ACTIVITY ?? null,
    placeOf: benchPlaceOf,
    dockerMachine: () => dockerMachine.machine(),
    enabled: benchLabEnabled,
    endpoint: async () =>
      (await loadEffectiveConfig(homedir())).layers.global.values.bench?.lab?.endpoint,
    // secrets.env first: the hub's own env copy goes stale when the file changes.
    token: () =>
      readSecretsEnvValue('AGENTBOX_BENCH_LAB_TOKEN') ?? process.env.AGENTBOX_BENCH_LAB_TOKEN,
    unbuilt: () => {
      const done = repo.listRuns(50, ALL_ORGANIZATIONS).filter((r) => r.state !== 'running');
      const built = repo.sendStates(done.map((r) => r.id));
      return done
        .filter((r) => !built.has(r.id))
        .map((run) => ({ run, cells: repo.listCells(run.id) }));
    },
    writeToken: (token) =>
      writeManagedSecrets(
        ['AGENTBOX_BENCH_LAB_TOKEN'],
        token === null ? {} : { AGENTBOX_BENCH_LAB_TOKEN: token },
      ),
    log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
  });
  globalThis.__AGENTBOX_HUB_BENCH_LAB_SEND = sender;
  const first = setTimeout(() => void sender.tick().catch(() => undefined), 3 * 60_000);
  first.unref();
  const hourly = setInterval(() => void sender.tick().catch(() => undefined), 60 * 60_000);
  hourly.unref();
  return createLabService({
    repo,
    onRunFinished: (run, cells) => {
      void sender
        .runFinished(run, cells)
        .catch((e: unknown) =>
          process.stdout.write(
            `agentbox-hub: bench lab: sending run ${run.id} failed: ${e instanceof Error ? e.message : String(e)}\n`,
          ),
        );
    },
    hub: {
      create: async (req) =>
        backend.create({
          projectId: await ensureProject(),
          agent: 'claude',
          provider: req.provider,
          name: req.name,
          prompt: req.prompt,
          opts: {
            ...(req.size ? { size: req.size } : {}),
            ...(req.location ? { location: req.location, locationPinned: true } : {}),
            // The lab project carries nothing; never ask.
            carrySkip: true,
          },
        }),
      getJob: (id) => backend.getJob(id, ALL_ORGANIZATIONS),
      destroy: (id) => backend.destroy(id),
      boxes: async () =>
        (await backend.getData({ tenant: ALL_ORGANIZATIONS })).boxes
          .filter((b) => !b.id.startsWith('job:'))
          .map((b) => ({ id: b.id, ...(b.name ? { name: b.name } : {}) })),
      sandboxes: (provider) => listProviderSandboxes(provider),
      configuredProviders: async () =>
        new Set((await backend.getData()).providers.filter((p) => p.configured).map((p) => p.id)),
    },
    measure: {
      turns: (boxId, sinceMs) => turnRows(boxId, sinceMs).turns,
      apiErrors: (boxId, sinceMs) => turnRows(boxId, sinceMs).errors,
      scores: (boxId) => perfOf(boxId)?.scores.map((s) => s.score) ?? [],
      io: (boxId) => perfOf(boxId)?.io ?? [],
      minutes: (boxId, sinceMs) => perfOf(boxId, sinceMs)?.buckets ?? [],
      placeOf: (boxId) => placementOfBoxId(boxId),
    },
    config: benchLabSettings,
    schedule: benchLabSettings,
    dockerMachine: () => dockerMachine.machine(),
    remoteEngine: remoteEngineOf,
    matrixContext: async (role) => ({
      role: await dockerMachine.role(role),
      // Plugin providers (not in the built-in table), each at its default.
      plugins: listProviderDescriptors()
        .filter((d) => !isProviderKind(d.name))
        .map((d) => pluginCell({ id: d.name, sizes: d.sizes, regions: d.regions })),
    }),
    enabled: benchLabEnabled,
    sizesOf: (provider) => {
      const d = resolveProviderDescriptor(provider);
      if (!d?.sizes) return null;
      return { sizes: d.sizes.map((s) => s.key), sizeAtCreate: d.sizeAppliesAt !== 'bake' };
    },
    price: listPrice,
    log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
  });
}

async function openMemoryService(
  dbPath: string,
  people: Pick<Parameters<typeof createMemoryService>[0], 'ownerOf' | 'defaultUser'>,
): Promise<MemoryService> {
  const { openSqliteMemoryRepo } = await import('./lib/history-sqlite');
  return createMemoryService({ repo: await openSqliteMemoryRepo(dbPath), ...people });
}

/** Parse a positive-int env override; undefined (→ the relay's default) if unset or junk. */
function positiveIntFromEnv(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

async function main(): Promise<void> {
  // localhost: provision the token gate secret and hand it to the middleware via
  // env (unless auth is explicitly off). Do this before Next starts so the mode
  // is settled for the first request.
  const {
    authMode,
    DEVICES_DB_PATH,
    HISTORY_ARCHIVE_DIR,
    HISTORY_DB_PATH,
    MCP_GRANTS_DB_PATH,
    STORE_DB_PATH,
  } = await import('./lib/auth-config');
  if (process.env.AGENTBOX_HUB_PROFILE === 'localhost' && process.env.AGENTBOX_HUB_AUTH !== 'off') {
    const { ensureHubToken } = await import('./lib/hub-token');
    process.env.AGENTBOX_HUB_TOKEN = await ensureHubToken();
  }

  // Standalone build (`agentbox hub`): hand Next its precompiled config so the
  // full next() API skips loadConfig() + the webpack hook — output:'standalone'
  // prunes webpack, so without this next() dies on `next/dist/compiled/webpack`.
  // Dev (`tsx server.ts`) has no required-server-files.json → unaffected.
  const dir = import.meta.dirname;
  if (!dev) {
    const rsfPath = path.join(dir, '.next', 'required-server-files.json');
    if (existsSync(rsfPath)) {
      const rsf = JSON.parse(readFileSync(rsfPath, 'utf8')) as { config: unknown };
      process.env.__NEXT_PRIVATE_STANDALONE_CONFIG ??= JSON.stringify(rsf.config);
      // Next resolves distDir ('./.next') against cwd; the CLI spawns us with an
      // arbitrary cwd, so anchor it here (the standalone `server.js` does the same).
      process.chdir(dir);
    }
  }

  const app = next({ dev, dir, hostname: host, port });
  await app.prepare();
  const handle = app.getRequestHandler();

  const store = await resolveStore(STORE_DB_PATH);

  // Custody (agent creds / project secrets / box SSH keys). Wired unconditionally
  // now: the `/api/v1/custody` routes reach it through globalThis and serve in
  // BOTH modes (the plan's "same path local ⇄ remote" rule — a local hub's own
  // `credentials push`/`pull` must round-trip). The relay daemon's `/admin/custody`
  // wire still fail-closes 503 without an admin token, so a plain localhost hub
  // exposes custody ONLY over its token-gated `/api/v1`, never the admin wire.
  const adminToken = process.env.AGENTBOX_RELAY_ADMIN_TOKEN ?? '';
  const custody: CustodyStore = new FsCustodyStore();

  // Password profiles (hetzner/vercel): create/upgrade the auth tables and
  // env-seed the admin. Dynamic import so localhost never loads node:sqlite /
  // better-auth.
  //
  // This runs BEFORE the socket opens. The gate validates a session against these
  // tables, so a request served between `listen` and the migration would find no
  // tables — it fails closed, but a cold start would answer 401 to a legitimately
  // signed-in user until the seed finished.
  const bootMode = authMode();
  let devices: DeviceService | undefined;
  if (bootMode === 'password') {
    const { ensureAuthReady } = await import('./lib/auth');
    await ensureAuthReady();
    // No one-time sign-in link survives a restart (lib/sign-in-links.ts).
    const { endSignInLinksAtStart } = await import('./lib/sign-in-links');
    await endSignInLinksAtStart(await (await import('./lib/db/index')).getAuthDb());
    process.stdout.write('agentbox-hub: auth ready\n');
    // Enrolled PCs (`agentbox hub login`). Only a password profile has an owner to
    // approve them; a local single-PC hub needs no enrollment at all.
    const { openSqliteDeviceRepo } = await import('./lib/devices-sqlite');
    const deviceRepo = await openSqliteDeviceRepo(DEVICES_DB_PATH);
    const service = createDeviceService({ repo: deviceRepo });
    devices = service;
    globalThis.__AGENTBOX_HUB_DEVICES = service;
    // A device acts with its owner's current role, which the token check reads
    // from memory: load it before the socket opens, and re-read it now and then
    // for changes made outside the hub's own member procedures.
    const [{ getAuthDb }, owners] = await Promise.all([
      import('./lib/db/index'),
      import('./app/(devices)/lib/device-owners'),
    ]);
    const authDb = await getAuthDb();
    await owners.prepareDeviceOwners(service, deviceRepo, authDb, (line) =>
      process.stdout.write(`agentbox-hub: ${line}\n`),
    );
    setInterval(() => {
      owners.reloadOwnerRoles(service, authDb).catch((err: unknown) => {
        process.stdout.write(
          `agentbox-hub: devices: reloading owner roles failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
    }, owners.OWNER_ROLES_RELOAD_MS).unref();
  }
  // MCP clients a person approved over OAuth (docs/plans/hub-mcp-access-plan.md,
  // Phase 2), on every profile: a local hub's operator approves with the hub cookie.
  // A grant acts with its person's current role, which the device service keeps.
  let mcpGrants: McpGrantService | undefined;
  try {
    const { openSqliteMcpGrantRepo } = await import('./lib/mcp-grants-sqlite');
    const service = createMcpGrantService({
      repo: await openSqliteMcpGrantRepo(MCP_GRANTS_DB_PATH),
      roleOf: (userId, organizationId) => devices?.memberRole(userId, organizationId) ?? null,
      // A grant with no person stands for the operator of a hub without users only.
      operatorRole: () => (authMode() === 'password' ? null : 'owner'),
    });
    service.sweep();
    setInterval(() => service.sweep(), 10 * 60_000).unref();
    mcpGrants = service;
    globalThis.__AGENTBOX_HUB_MCP_GRANTS = service;
  } catch (err) {
    process.stdout.write(
      `agentbox-hub: MCP client sign-in disabled — ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
  if (bootMode === 'locked') {
    process.stdout.write(
      'agentbox-hub: WARNING — BETTER_AUTH_SECRET is not set, so nobody can sign in and every ' +
        'request will be refused with 503. Redeploy with `agentbox hub update`, or set ' +
        'AGENTBOX_HUB_AUTH=off to serve deliberately without auth.\n',
    );
  }

  // `hub.gitAuth=gh`: make the stored GitHub token visible to git and `gh`
  // before anything can need it — the create worker clones with it, and the
  // relay's bundle path pushes with it. Must run before startRelayDaemon, whose
  // executor can service a git RPC as soon as it is listening.
  const gitAuth = await configureHubGitCredentials((line) =>
    process.stdout.write(`agentbox-hub: ${line}\n`),
  );
  if (gitAuth === 'no-token') {
    process.stdout.write(
      'agentbox-hub: no GitHub token stored — git push/clone will only work if a GitHub App is configured (hub.gitAuth=app)\n',
    );
  }
  // Per-owner GitHub accounts: same timing constraint as above.
  await activateHubGitAccounts((line) => process.stdout.write(`agentbox-hub: ${line}\n`));
  // GitHub per repo and per box owner (App installation, account, default
  // only without users; PRs as the owner): same timing constraint as above.
  process.stdout.write(
    `agentbox-hub: GitHub credentials: ${installHubGitHubCredentials(isControlBoxProcess(process.env))}\n`,
  );

  // The relay resolves cloud backends (git push / download / gh pr head probe)
  // through an injected loader — its own bundle carries no provider packages and
  // the published hub ships no node_modules to resolve them from. Register before
  // startRelayDaemon: the keepalive loop memoizes a failed resolve per backend
  // name for the life of the process.
  setCloudBackendLoader(cloudBackendLoader);
  // The hub creates docker boxes too (its own provider importer pulls
  // @agentbox/sandbox-docker in), and `sandbox-docker` receives agents rather
  // than importing them — so it needs the same one-call wiring the CLI does.
  // Without it a hub-driven create dies on `requireAgentSyncModule`.
  registerAllAgentModules();
  // The hub creates docker boxes too, so it needs installed agents' behavior as
  // much as the CLI does. Failures are logged, never fatal.
  for (const f of (await registerInstalledAgentModules()).failed) {
    console.warn(`agent package "${f.packageName}" not loaded — ${f.reason}`);
  }

  const pcSkillsMaxBytes = await loadEffectiveConfig(homedir())
    .then((c) => c.effective.skills.maxSkillBytes)
    .catch(() => undefined);
  const hostReachTimeoutFromConfig = await loadEffectiveConfig(homedir())
    .then((c) => c.effective.relay.hostReachTimeoutMs)
    .catch(() => undefined);
  // THIS hub's own setting, never a client's: it names the GitHub App (or the
  // stored token) that leases push credentials here, so a box it builds must be
  // told how the hub it registers against authenticates.
  const hubGitAuthMode = await loadEffectiveConfig(homedir())
    .then((c) => c.effective.hub.gitAuth)
    .catch(() => undefined);
  // The LLM egress proxy (llm-accounts Phase 7): listening only once this
  // machine opted in (global `llm.proxy: forward` or `llm.proxyUrl`), so a hub
  // that never uses it opens no extra port. A create asking for `forward`
  // without that is refused by the resolver with the same rule.
  const llmProxyPort = await loadEffectiveConfig(homedir())
    .then((c) => (llmProxyListenerEnabled(c.effective.llm) ? c.effective.llm.proxyPort : undefined))
    .catch(() => undefined);

  // Session history (docs/agent-history-plan.md). Built before the relay, which
  // ships docker boxes into it in-process and forwards in-box shippers' frames.
  // A failure to open it costs the hub its history, never its boot.
  // Whose a box is, for the person on its sessions and memory versions. The
  // relay store joins once the daemon exists; until then records answer.
  globalThis.__AGENTBOX_HUB_BOX_OWNERS = historyBoxes({
    records: cachedBoxes,
    registration: async (boxId, organizationId) =>
      globalThis.__AGENTBOX_BOX_SOURCE?.getBox(
        boxId,
        organizationId ? { organizationId, teamId: null } : ALL_ORGANIZATIONS,
      ),
    inLedger: async (boxId, organizationId) => {
      const ledger = globalThis.__AGENTBOX_HUB_ACTIVITY;
      if (!ledger) return false;
      const rows = await ledger.list({ boxId, limit: 1 }, { organizationId, teamId: null });
      return rows.length > 0;
    },
  });
  const firstOwner = cachedFirstOwner(bootMode === 'password');
  const history = await openHistoryService(HISTORY_DB_PATH, HISTORY_ARCHIVE_DIR, {
    ownerOf: (boxId) =>
      globalThis.__AGENTBOX_HUB_BOX_OWNERS?.ownerOf(boxId) ?? Promise.resolve(null),
    // A host session's computer: its enrolled device's owner.
    hostOwnerOf: async (hostId) =>
      globalThis.__AGENTBOX_HUB_DEVICES?.list().find((d) => d.id === hostId)?.userId ?? null,
    defaultUser: firstOwner,
  }).catch((e: unknown) => {
    process.stdout.write(
      `agentbox-hub: session history disabled — ${e instanceof Error ? e.message : String(e)}\n`,
    );
    return undefined;
  });
  globalThis.__AGENTBOX_HUB_HISTORY = history;
  // Box claude sessions written into this PC's `~/.claude/projects` (usage
  // dashboard Phase 4a). `history.materialize` is read per project on every write.
  // Only where this machine is a PC: nobody runs claude in a deployed hub's home.
  const materializer =
    history && hubRunsOnPc()
      ? createSessionMaterializer({
          history,
          log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
        })
      : undefined;
  materializer?.start();
  // The activity ledger (usage dashboard Phase 1). Opened before the relay,
  // whose push and create-job hooks and autopause loop write to it. Like
  // history, a failure costs the hub its ledger, never its boot.
  const activity = await openActivityLedger().catch((e: unknown) => {
    process.stdout.write(
      `agentbox-hub: activity ledger disabled — ${e instanceof Error ? e.message : String(e)}\n`,
    );
    return undefined;
  });
  globalThis.__AGENTBOX_HUB_ACTIVITY = activity;
  // After the ledger: its start-up placement backfill resolves destroyed boxes there.
  history?.start();
  if (activity) {
    void ensureActivityBackfill(activity)
      .then((r) => {
        if (r) {
          process.stdout.write(
            `agentbox-hub: activity ledger backfilled ${String(r.inserted)} event(s) from ${String(r.workspaces)} workspace timeline(s)\n`,
          );
        }
      })
      .catch((e: unknown) => {
        process.stdout.write(
          `agentbox-hub: activity backfill failed — ${e instanceof Error ? e.message : String(e)}\n`,
        );
      });
  }
  // Usage contributions (usage dashboard Phase 4b). Every hub takes them (a PC
  // pushes to the control box it is configured with); every hub with a configured
  // control box pushes its own, every 5 minutes when they changed. A control box
  // resolves no control box of its own, so it never pushes.
  globalThis.__AGENTBOX_HUB_USAGE_CONTRIBUTIONS = new ContributionStore(
    path.join(path.dirname(HISTORY_DB_PATH), 'usage-contributions'),
  );
  if (history || activity) {
    const pusher = createContributionPusher({
      enabled: () =>
        loadEffectiveConfig(homedir())
          .then((c) => c.effective.history.contributeUsage)
          .catch(() => true),
      target: () => resolveControlBox(),
      machineId: () => tryGetMachineId(),
      build: (o) =>
        buildContribution({ history: history?.repo ?? null, ledger: activity ?? null }, o),
      log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
    });
    globalThis.__AGENTBOX_HUB_USAGE_PUSHER = pusher;
    const first = setTimeout(() => void pusher.tick(), 30_000);
    first.unref();
    const t = setInterval(() => void pusher.tick(), 5 * 60_000);
    t.unref();
  }
  // Per-box resource buckets (benchmark Phase 2), same db file, own connection.
  // Fed by the relay's box-status hook below; a failure costs only this.
  const perf = await openPerfService(HISTORY_DB_PATH).catch((e: unknown) => {
    process.stdout.write(
      `agentbox-hub: perf store disabled — ${e instanceof Error ? e.message : String(e)}\n`,
    );
    return undefined;
  });
  globalThis.__AGENTBOX_HUB_PERF = perf;
  perf?.start();
  // Per-turn throughput and API errors (benchmark Phase 3): the history repo
  // writes them as it parses; this reads and prunes them.
  // Only the history repo writes them: no history, no store.
  const perfTurns = history
    ? await openPerfTurnsService(HISTORY_DB_PATH).catch((e: unknown) => {
        process.stdout.write(
          `agentbox-hub: perf turns disabled — ${e instanceof Error ? e.message : String(e)}\n`,
        );
        return undefined;
      })
    : undefined;
  globalThis.__AGENTBOX_HUB_PERF_TURNS = perfTurns;
  perfTurns?.start();
  openBenchShare(HISTORY_DB_PATH);
  // Agent memory (Phase 4), same db file, own connection.
  const memory = history
    ? await openMemoryService(HISTORY_DB_PATH, {
        ownerOf: (boxId) =>
          globalThis.__AGENTBOX_HUB_BOX_OWNERS?.ownerOf(boxId) ?? Promise.resolve(null),
        defaultUser: firstOwner,
      }).catch((e: unknown) => {
        process.stdout.write(
          `agentbox-hub: agent memory disabled — ${e instanceof Error ? e.message : String(e)}\n`,
        );
        return undefined;
      })
    : undefined;
  globalThis.__AGENTBOX_HUB_MEMORY = memory;
  // The MCP server (Phase 6): boxes reach it through the relay (`mcp.message`,
  // scoped to the box), hub-credential clients at `POST /api/mcp`.
  const hubMachineId = tryGetMachineId();
  let relayForMcp: Pick<RelayServerHandle, 'prompts' | 'subscribers'> | null = null;
  const mcpServer = createMcpServer({
    name: 'agentbox',
    version: process.env.AGENTBOX_CLI_VERSION ?? 'dev',
    instructions: MCP_INSTRUCTIONS,
    hubInstructions: MCP_HUB_INSTRUCTIONS,
    boxInstructions: MCP_BOX_INSTRUCTIONS,
    toolSets: [
      (() => {
        const tools = historyMcpTools({
          history: () => history,
          memory: () => memory,
          log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
        });
        return () => tools;
      })(),
      (() => {
        const tools = skillsMcpTools({
          store: () => custody,
          log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
        });
        return () => tools;
      })(),
      (() => {
        const tools = boxesMcpTools();
        return () => tools;
      })(),
    ],
  });
  const hubMcpScope: McpHubScope = {
    kind: 'hub',
    origin: { boxId: null, boxName: 'hub', ...(hubMachineId ? { hostId: hubMachineId } : {}) },
    approve: (req) =>
      relayForMcp
        ? askMcpApproval(relayForMcp.prompts, relayForMcp.subscribers, 'hub', req)
        : Promise.resolve(false),
    redact: (bytes) => Promise.resolve(bytes),
  };
  // Library servers in hub placement (docs/mcp-servers-plan.md, Phase 2): the
  // relay routes a box's `mcp.message {server}` here; the hub holds the keys.
  const mcpLive = createMcpLive({
    store: custody,
    version: process.env.AGENTBOX_CLI_VERSION ?? 'dev',
    port,
    log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
  });
  globalThis.__AGENTBOX_HUB_MCP_PROXY = mcpLive.live;
  globalThis.__AGENTBOX_HUB_MCP = {
    handle: (message, opts) =>
      mcpServer.handle(message, {
        ...hubMcpScope,
        skillBytes: opts?.skillBytes === true,
        ...(opts?.tenant ? { tenant: opts.tenant } : {}),
        ...(opts?.rpc ? { rpc: opts.rpc } : {}),
        ...(opts?.grantScopes ? { grantScopes: opts.grantScopes } : {}),
      }),
  };

  const daemon = await startRelayDaemon({
    port,
    host,
    // Omitted → the relay builds its in-memory store (the localhost default).
    store,
    custody,
    adminToken,
    ...(llmProxyPort !== undefined ? { llmProxyPort } : {}),
    ...(history ? { history } : {}),
    ...(memory ? { memory } : {}),
    mcp: (scope, message) => mcpServer.handle(message, scope),
    mcpUpstream: mcpLive.live.proxy.handle,
    mcpAudit: (scope, rec) => mcpLive.live.proxy.recordCall(scope, rec),
    ...(perf
      ? { onBoxStatus: (boxId, snapshot, tenant) => perf.ingest(boxId, snapshot, tenant) }
      : {}),
    // A device token is accepted wherever a PC used the shared admin token.
    ...(devices ? { deviceAuth: relayDeviceAuth(devices) } : {}),
    // A hub with users files each person's agent logins in their own slot; the
    // shared admin token reads and writes the first owner's.
    ...(bootMode === 'password'
      ? {
          custodySlots: {
            firstOwner: async () =>
              (await import('./app/(system)/lib/custody-slots')).custodyFirstOwner(),
          },
        }
      : {}),
    // A box that must lose a removed person's login posted one, so it is up:
    // delete it now rather than at the removal's next retry.
    onPendingLoginClear: (boxId, agent) => {
      void import('./app/(boxes)/lib/box-removal')
        .then((m) => m.clearPendingLoginNow(boxId, agent))
        .catch((err: unknown) =>
          process.stdout.write(
            `agentbox-hub: login clear for ${boxId}/${agent} failed: ${err instanceof Error ? err.message : String(err)}\n`,
          ),
        );
    },
    // Custody carries project seed tars, which dwarf the relay's 1 MiB
    // control-plane body cap. Env-tunable so a control box with unusually large
    // untracked seeds can be raised without a rebuild (`relay.custodyMaxBodyBytes`
    // is the PC-side spelling; the hub reads its own env).
    custodyMaxBodyBytes: positiveIntFromEnv(process.env.AGENTBOX_CUSTODY_MAX_BODY_BYTES),
    // The streaming blob surface's own cap (`relay.custodyMaxBlobBytes`), which
    // governs `carry:` payloads rather than seed tars.
    custodyMaxBlobBytes: positiveIntFromEnv(process.env.AGENTBOX_CUSTODY_MAX_BLOB_BYTES),
    ...(pcSkillsMaxBytes !== undefined ? { pcSkillsMaxBytes } : {}),
    // A password profile IS the control box: it brokers host actions that need
    // the user's own files (`cp`) out to that machine's relay over
    // `/admin/hostreach/*` instead of running them here, where the box's
    // recorded workspace is a temp clone the create worker already deleted.
    // Same signal as the durable-subscriber floor below.
    controlPlane: authMode() === 'password',
    // Env first (a deploy can set it without a config file), then this control
    // box's own `relay.hostReachTimeoutMs`. Read HERE because this is the machine
    // that does the waiting — the key on a user's laptop governs nothing, which
    // is what made it inert when it was only ever read from the env.
    hostReachTimeoutMs:
      positiveIntFromEnv(process.env.AGENTBOX_HOST_REACH_TIMEOUT_MS) ?? hostReachTimeoutFromConfig,
    logger: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
    // Next parses req.url itself when parsedUrl is omitted.
    uiHandler: (req, res) => {
      // The box screen proxy authenticates by its own ticket and never reaches
      // Next (lib/screen-proxy.ts).
      if (handleScreenRequest(req, res)) return;
      // Stamp the loopback verdict for the peer-gated Next routes (custody
      // byte-read). We own the socket here, so req.socket.remoteAddress is the real
      // peer; STRIP any client-supplied copy first so a remote caller can't forge
      // "I'm loopback", then set it only when the request is local end to end
      // (a tunnel connects from loopback too; same rule as the relay's /admin/*
      // gate). Absence (the delete) means non-local — fail-closed. See lib/peer.ts.
      delete req.headers[PEER_LOOPBACK_HEADER];
      if (isLocalRequest(req.socket.remoteAddress, req.headers)) {
        req.headers[PEER_LOOPBACK_HEADER] = '1';
      }
      // Same strip-then-stamp for the device a Bearer belongs to: the gate
      // (proxy.ts) cannot open the devices database, so it trusts this header.
      delete req.headers[SOURCE_IP_HEADER];
      const xff = req.headers['x-forwarded-for'];
      req.headers[SOURCE_IP_HEADER] = sourceAddress(
        req.socket.remoteAddress,
        Array.isArray(xff) ? xff.join(',') : xff,
      );
      delete req.headers[DEVICE_ID_HEADER];
      delete req.headers[DEVICE_ORGANIZATION_HEADER];
      delete req.headers[DEVICE_TEAM_HEADER];
      delete req.headers[DEVICE_USER_HEADER];
      delete req.headers[DEVICE_ROLE_HEADER];
      // proxy.ts overwrites these on what it gates; the paths outside its
      // matcher must not receive a client's copy either.
      stripGateHeaders(req.headers);
      const device = devices?.verifyToken(bearerOf(req.headers.authorization));
      if (device) {
        req.headers[DEVICE_ID_HEADER] = device.id;
        req.headers[DEVICE_ORGANIZATION_HEADER] = device.organizationId;
        if (device.teamId) req.headers[DEVICE_TEAM_HEADER] = device.teamId;
        if (device.userId) req.headers[DEVICE_USER_HEADER] = device.userId;
        const role = devices?.roleOf(device);
        if (role) req.headers[DEVICE_ROLE_HEADER] = role;
      }
      // An MCP client's OAuth access token opens `/api/mcp` and nothing else.
      delete req.headers[MCP_GRANT_HEADER];
      const bearer = bearerOf(req.headers.authorization);
      if (
        mcpGrants &&
        bearer.startsWith(MCP_ACCESS_TOKEN_PREFIX) &&
        (req.url ?? '').split('?')[0] === '/api/mcp'
      ) {
        const verified = mcpGrants.verifyAccess(bearer);
        if (verified) {
          const g = verified.grant;
          const stamp: McpGrantStamp = {
            id: g.id,
            organizationId: g.organizationId,
            teamId: g.teamId,
            userId: g.userId,
            role: verified.role,
            scopes: g.scopes,
          };
          req.headers[MCP_GRANT_HEADER] = JSON.stringify(stamp);
        }
      }
      void handle(req, res);
    },
  });

  // Share the host backend (box list + lifecycle + approvals) and the live-update
  // notifier with Next server code via globalThis. The backend reads the relay
  // handle's in-process prompt map for approvals (block mode); the notifier drives
  // the /api/events SSE stream. __AGENTBOX_BOX_SOURCE (the Store) is kept for the
  // deferred poll-mode path only.
  // The screen proxy's WebSocket (noVNC's RFB stream). Only `Upgrade: websocket`
  // is taken; see installScreenUpgrade for what happens to the rest.
  installScreenUpgrade(daemon.handle.server, { ownsUpgrades: !dev });

  globalThis.__AGENTBOX_BOX_SOURCE = daemon.handle.store;
  relayForMcp = daemon.handle;
  mcpLive.attachRelay(daemon.handle);
  globalThis.__AGENTBOX_HUB_MCP_PC = createHubMcpPcBackend(daemon.handle);
  // Skill proposals from boxes (hub-skills Phase 7): one approval each, in the
  // same prompt mailbox, under the box that wrote the skill. Published only once
  // the mailbox exists, so the route answers 503 rather than a `pending` no one
  // is ever asked about.
  globalThis.__AGENTBOX_HUB_SKILL_PROPOSALS = createSkillProposals({
    store: custody,
    approve: (boxId, req) =>
      askMcpApproval(daemon.handle.prompts, daemon.handle.subscribers, boxId, req),
    // The library's current version is unpacked for the diff: custody's cap.
    libraryMaxBytes:
      positiveIntFromEnv(process.env.AGENTBOX_CUSTODY_MAX_BLOB_BYTES) ?? 100 * 1024 * 1024,
    log: (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
    // The backend is built just below; an approval lands long after.
    changed: (names) => globalThis.__AGENTBOX_HUB_BACKEND?.skillsChanged(names),
    ownerOf: (boxId) =>
      globalThis.__AGENTBOX_HUB_BOX_OWNERS?.ownerOf(boxId) ?? Promise.resolve(null),
  });
  // Where this hub's timeline rows go, and where its manager records live. With
  // a control box configured the store (workspaces, tasks, log, managers) is
  // THERE, so the rows this hub produces for its own boxes are forwarded rather
  // than written to a disk that has no workspace on it, and a manager it starts
  // in tmux here is registered there. A control box resolves to none — it IS the
  // store. Both are chosen BEFORE the backend is built, which reads them once.
  const warn = (line: string): void => void process.stdout.write(`agentbox-hub: ${line}\n`);
  const sink = await configureTimelineSinkFromConfig({ warn });
  const managerRecords = await configureManagerStoreFromConfig({ warn });
  globalThis.__AGENTBOX_HUB_BACKEND = createHubBackend(daemon.handle);
  // A hub that has users: rows from before owners go to its first owner, once.
  if (bootMode === 'password') {
    const [{ backfillOwners, OWNER_BACKFILL_MARKER }, people, relay, sandboxCore] =
      await Promise.all([
        import('./app/(boxes)/lib/owner-backfill'),
        import('./app/(iam)/lib/people'),
        import('@agentbox/relay'),
        import('@agentbox/sandbox-core'),
      ]);
    const relayStore = daemon.handle.store;
    await backfillOwners({
      firstOwner: () => people.firstOwnerId(),
      marker: people.authMarker(OWNER_BACKFILL_MARKER),
      records: async (userId) => {
        let n = 0;
        await sandboxCore.mutateState((state) => ({
          ...state,
          boxes: state.boxes.map((b) => {
            if (b.ownerUserId) return b;
            n++;
            return { ...b, ownerUserId: userId };
          }),
        }));
        return n;
      },
      ...(relayStore.assignUnowned
        ? { store: (userId: string) => relayStore.assignUnowned!(userId) }
        : {}),
      managers: (userId) =>
        managerRecords.kind === 'remote' ? Promise.resolve(0) : relay.assignUnownedManagers(userId),
      log: warn,
    }).catch((e: unknown) => {
      warn(`owners: the upgrade did not run: ${e instanceof Error ? e.message : String(e)}`);
    });
    // The box instructions from before users become the first owner's, so a
    // box with no owner never gets them (box-instructions-store.ts).
    await people
      .firstOwnerId()
      .then(async (owner) => {
        if (!owner) return;
        const r = await sandboxCore.adoptHubWideBoxInstructions(owner);
        if (r) warn(`box instructions: the hub-wide text was ${r} for user ${owner}`);
      })
      .catch((e: unknown) => {
        warn(
          `box instructions: the upgrade did not run: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
    await import('./app/(subscriptions)/lib/account-owners')
      .then((m) =>
        m.backfillAccountOwners({
          firstOwner: () => people.firstOwnerId(),
          marker: people.authMarker(m.ACCOUNT_OWNERS_MARKER),
          log: warn,
        }),
      )
      .catch((e: unknown) => {
        warn(
          `accounts: the owner upgrade did not run: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
    // The default token serves nobody on a hub with users: it becomes the
    // first owner's git account, once. In the background, so a slow GitHub
    // never holds the boot.
    void globalThis.__AGENTBOX_HUB_BACKEND
      .migrateDefaultGitToken?.(loadHubGitToken(), hubGitTokenHost())
      .catch((e: unknown) => {
        warn(
          `git accounts: the default token upgrade did not run: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
    // After the boxes have owners: a session takes its box's.
    void history
      ?.backfillUsers()
      .then((n) => {
        if (n > 0) warn(`history: stamped the person on ${String(n)} session(s)`);
      })
      .catch((e: unknown) => {
        warn(`history: person backfill failed: ${e instanceof Error ? e.message : String(e)}`);
      });
  }
  // Lab benchmark runs: after the backend, which creates and destroys their boxes.
  globalThis.__AGENTBOX_HUB_BENCH_LAB_ENABLED = benchLabEnabled;
  await openBenchLab(HISTORY_DB_PATH, globalThis.__AGENTBOX_HUB_BACKEND, perf, perfTurns)
    .then((lab) => {
      globalThis.__AGENTBOX_HUB_BENCH_LAB = lab;
      lab.start();
    })
    .catch((e: unknown) => {
      process.stdout.write(
        `agentbox-hub: lab benchmark disabled — ${e instanceof Error ? e.message : String(e)}\n`,
      );
    });
  if (activity) {
    startActivityPrSweep({ gh: defaultGhExec, log: warn });
  }
  if (sink.kind === 'remote') {
    process.stdout.write('agentbox-hub: timeline events forward to the control box\n');
  }
  if (managerRecords.kind === 'remote') {
    // The managers themselves keep running here; only their records travel.
    process.stdout.write('agentbox-hub: manager records live on the control box\n');
    startManagerHeartbeats({
      backend: globalThis.__AGENTBOX_HUB_BACKEND,
      intervalMs: HEARTBEAT_INTERVAL_MS,
      warn,
    });
  }
  // A pty host outlives the hub, so a crashed one's socket and meta are only
  // ever cleaned up by someone looking — this is that someone.
  startPtyJanitor({ warn });
  // `accounts.onLimit` (hub settings 3c): a box whose account is at its limit
  // is offered, or moved to, the next account of its agent.
  {
    const backend = globalThis.__AGENTBOX_HUB_BACKEND;
    const watch = createLimitWatch({
      onLimit: async () =>
        ((await loadEffectiveConfig(homedir())).effective.accounts?.onLimit ?? 'ask') as OnLimit,
      accounts: async () => (await backend.listAccounts()).accounts,
      firstOwner: async () =>
        bootMode === 'password' ? (await import('./app/(iam)/lib/people')).firstOwnerId() : null,
      runningBoxes: async () => {
        const own = new Set((await readState()).boxes.map((b) => b.id));
        return (await backend.getData({ tenant: ALL_ORGANIZATIONS })).boxes
          .filter((b) => b.status === 'running')
          .map((b) => ({
            owned: own.has(b.id),
            id: b.id,
            name: b.name ?? b.id,
            provider: b.provider,
            agents: b.agents ?? (b.lastAgent ? [b.lastAgent] : []),
            ...(b.accounts ? { accounts: b.accounts } : {}),
            ...(b.owner?.id ? { ownerUserId: b.owner.id } : {}),
          }));
      },
      loginSwitchable: (agent) =>
        (AGENT_SYNC_SPECS.find((x) => x.id === agent)?.sessionFiles?.length ?? 0) > 0,
      confirm: async (boxId, message, detail) =>
        (
          await askPrompt(
            daemon.handle.prompts,
            daemon.handle.subscribers,
            boxId,
            {
              kind: 'confirm',
              message,
              detail,
              defaultAnswer: 'n',
              context: { command: 'switch account' },
            },
            { noAutoApprove: true },
          )
        ).answer === 'y',
      switchAccount: (boxId, req) => backend.switchBoxAccount(boxId, req),
      log: (line) => warn(`account limit: ${line}`),
    });
    const t = setInterval(() => void watch.tick().catch(() => undefined), 60_000);
    t.unref();
  }
  // Removals with something left (a box that was out of reach, a hub that
  // stopped mid-way): retried at boot and every 10 minutes after.
  if (bootMode === 'password') {
    const backend = globalThis.__AGENTBOX_HUB_BACKEND;
    const sweep = () =>
      void backend
        .sweepRemovals()
        .catch((err: unknown) =>
          warn(`removals: ${err instanceof Error ? err.message : String(err)}`),
        );
    sweep();
    const t = setInterval(sweep, 10 * 60_000);
    t.unref();
  }
  globalThis.__AGENTBOX_HUB_NOTIFIER = daemon.handle.hubNotifier;
  // Payload-carrying prompt fan-out for the `/api/v1` prompt-stream route (the
  // attach footer). Reaches the relay handle's in-process subscribers/prompts/
  // notices through this seam so @agentbox/relay stays out of Next's bundle.
  globalThis.__AGENTBOX_HUB_PROMPTS = {
    subscribe: (boxId, listener) => daemon.handle.subscribers.addListener(boxId, listener),
    backlog: (boxId) => ({
      prompts: daemon.handle.prompts.forBox(boxId),
      notices: daemon.handle.notices.forBox(boxId),
      // Latest status snapshot, so an attaching footer renders the agent
      // activity + service count immediately instead of sitting on `unknown`
      // until the box's next heartbeat (up to 15s).
      status: daemon.handle.statusStore.get(boxId),
    }),
  };
  // On a control box (password profile) the always-on web UI + `/api/v1/approvals`
  // are a durable place to answer, so declare the hub the durable subscriber: a
  // host-action gate (git.push, cp, …) parks its confirm instead of auto-denying
  // when no wrapper is attached — the laptop-off case that is the whole point of a
  // control box. A plain local hub keeps floor 0 (auto-deny when nothing attached;
  // the user is present and an unattended local box shouldn't wedge forever).
  if (authMode() === 'password') daemon.handle.subscribers.setDurableFloor(1);
  // The custody store (agent creds / project seeds / bake records / box SSH keys),
  // for the Custody + project-Seed routes (list/read/write). Wired in both modes
  // now, so a localhost hub serves its own `/api/v1/custody` too. Shared via
  // globalThis (like the backend) so @agentbox/relay stays out of Next's bundle:
  // a route that constructed `new FsCustodyStore()` itself would ERR_MODULE_NOT_FOUND
  // on execa in the standalone build.
  globalThis.__AGENTBOX_HUB_CUSTODY = custody;
  globalThis.__AGENTBOX_HUB_LOGIN_MISMATCHES = (boxId) =>
    daemon.handle.credentialsFanout?.loginMismatchesOf(boxId) ?? [];
  // A hub with users: the agent logins stored before person slots become the
  // first owner's, once (custody-slots.ts). A request reaching custody first
  // runs the same upgrade before it reads.
  if (bootMode === 'password') {
    await import('./app/(system)/lib/custody-slots')
      .then((m) =>
        m.ensureCustodySlotsMigrated((l) => void process.stdout.write(`agentbox-hub: ${l}\n`)),
      )
      .catch((e: unknown) => {
        process.stdout.write(
          `agentbox-hub: custody: the slot upgrade did not run: ${e instanceof Error ? e.message : String(e)}\n`,
        );
      });
  }
  // The blob route enforces the same cap the relay's own blob surface does, so a
  // payload can't sneak past by arriving on `/api/v1` instead of `/admin`.
  globalThis.__AGENTBOX_HUB_CUSTODY_MAX_BLOB_BYTES = positiveIntFromEnv(
    process.env.AGENTBOX_CUSTODY_MAX_BLOB_BYTES,
  );

  // System / Build facts for the /api/v1/system route, read from @agentbox/sandbox-core
  // HERE (the custom server's scope, outside Next's bundle) and handed across as plain
  // data. The route must not import @agentbox/sandbox-core itself — it depends on execa
  // (serverExternalPackages), and a route-level runtime import fails in the standalone
  // build the same way a bundled FsCustodyStore does.
  globalThis.__AGENTBOX_HUB_SYSTEM = {
    preparedBase(provider) {
      const base = (readPreparedStateRaw(provider) as PreparedBaseSnapshot | null)?.base;
      if (!base) return null;
      return {
        fingerprint: base.contextSha256 ? shortFingerprint(base.contextSha256) : undefined,
        cliVersion: base.cliVersion,
        bakedAt: base.createdAt,
        imageRef: base.imageRef != null ? String(base.imageRef) : undefined,
      };
    },
    deployRecord() {
      try {
        const rec = JSON.parse(
          readFileSync(controlPlaneDeployPath(), 'utf8'),
        ) as ControlPlaneDeployRecord;
        // Whitelist the non-sensitive fields (+ the build `source`); the SSH key dir,
        // server/firewall ids and admin CIDR are operational detail the route omits.
        return {
          source: rec.source ?? null,
          provider: rec.provider,
          url: rec.url,
          publicUrl: rec.publicUrl,
          tunnel: rec.tunnel,
          autostart: rec.autostart,
          port: rec.port,
          bind: rec.bind,
        };
      } catch {
        return null; // no deploy record on this machine (a plain hub)
      }
    },
    custodyAgentIds: () => AGENT_SYNC_SPECS.map((spec) => spec.id),
    hostCarried: () =>
      collectHostCarried(AGENT_SYNC_SPECS, { agentConfig: !isDeployedHubProcess() }),
    // The agent picker's catalog. `visibleAgentSpecs()` (not AGENT_SYNC_SPECS)
    // because this one is asked on a human's behalf: it drops the `example`
    // canary that exists only to exercise the registry seam.
    agents: () => collectAgentCatalog(visibleAgentSpecs()),
    boxImage() {
      // The facts an "why didn't it pull the prebuilt image?" investigation
      // needs, and which otherwise have to be reconstructed by hand from
      // docker-prepared.json + config + the registry: which of the two published
      // variants this host asks for, and the exact tag it resolves to.
      try {
        const base = (readPreparedStateRaw('docker') as PreparedBaseSnapshot | null)?.base;
        const sha = base?.contextSha256;
        return {
          registry: BOX_IMAGE_REGISTRY,
          pullTag: sha ? registryRefForSha(sha) : undefined,
          stampedFingerprint: sha ? shortFingerprint(sha) : undefined,
          imageRef: base?.imageRef != null ? String(base.imageRef) : undefined,
          bakedAt: base?.createdAt,
        };
      } catch {
        return null;
      }
    },
  };

  // Auth tables + admin seed already ran above, before the socket opened.
  const mode = bootMode;

  // Resident create worker (control box). Gated on AGENTBOX_HUB_WORKER=on so the
  // localhost profile never starts it; runs in-process because SQLite is
  // single-writer (phase 1). Node-only module, dynamically imported so Next
  // never sees the provider/git graph.
  let worker: { stop: () => Promise<void> } | undefined;
  if (process.env.AGENTBOX_HUB_WORKER === 'on') {
    const { startHubWorker } = await import('./lib/hub-worker');
    worker = startHubWorker({
      store: daemon.handle.store,
      // A committed `repos:` naming a new repo asks the approvals queue.
      prompts: daemon.handle.prompts,
      log: (line) => process.stdout.write(`agentbox-hub-worker: ${line}\n`),
      publicUrl: process.env.AGENTBOX_HUB_PUBLIC_URL,
      adminCidr: process.env.AGENTBOX_HUB_ADMIN_CIDR,
      ...(hubGitAuthMode ? { gitAuth: hubGitAuthMode } : {}),
      mockCreate: process.env.AGENTBOX_HUB_WORKER_MOCK === '1',
    });
  }

  process.stdout.write(`agentbox-hub: listening on ${host}:${String(port)} (dev=${String(dev)})\n`);
  if (mode === 'token') {
    // Bound wide, but the token URL is for THIS machine — print a loopback host so
    // it's clickable (0.0.0.0 is not a usable address in a browser).
    const openHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    process.stdout.write(
      `agentbox-hub: open http://${openHost}:${String(port)}/?token=${process.env.AGENTBOX_HUB_TOKEN ?? ''}\n`,
    );
  }

  const shutdown = (signal: string): void => {
    process.stdout.write(`agentbox-hub: ${signal} — shutting down\n`);
    history?.stop();
    materializer?.stop();
    void (worker?.stop() ?? Promise.resolve()).finally(() =>
      daemon.stop().finally(() => process.exit(0)),
    );
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  process.stderr.write(
    `agentbox-hub: fatal ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
