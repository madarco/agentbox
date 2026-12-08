import type { TenantScope } from '@agentbox/core';
import { spawn } from 'node:child_process';
import {
  isLocalDockerBox,
  ownerStampOf,
  registrationFromRecord,
  type BoxRecord,
  type LlmProxyRecord,
} from '@agentbox/core';
import { randomBytes } from 'node:crypto';
import { existsSync, openSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_RELAY_PORT,
  RELAY_CONTAINER_NAME,
  RELAY_IMAGE_REF,
  RELAY_NETWORK_NAME,
  type BoxWorktree,
  type SkillSelection,
} from '@agentbox/relay';
import {
  adoptDeployedHubPort,
  ensureHub,
  fetchHealthz,
  isDeployedHubProcess,
  killPid,
  pingHealthz,
  portIsOccupied,
  processAlive,
  refuseOnDeployedHub,
  relayPort,
  resolveCliEntry,
  shouldReclaimForVersion,
  registrationOrigin,
  type HealthzBody,
  type RegistrationOrigin,
  type RelayReuseHealth,
} from '@agentbox/sandbox-core';
import { containerExists, removeContainer } from './docker.js';
import type { GitWorktreeRecord } from './state.js';

// The generic process / `/healthz` probes moved to `@agentbox/sandbox-core`
// (`hub-process.ts`) so a docker-free host can start / probe the hub without
// importing docker machinery. Re-exported here so existing
// `@agentbox/sandbox-docker` importers (and the version-gate test) keep working.
export {
  fetchHealthz,
  killPid,
  pingHealthz,
  portIsOccupied,
  processAlive,
  relayPort,
  resolveCliEntry,
  shouldReclaimForVersion,
  type HealthzBody,
  type RelayReuseHealth,
};

const STATE_DIR = join(homedir(), '.agentbox');
const PID_FILE = join(STATE_DIR, 'relay.pid');
/** The hub's pidfile — cleared when a relay takes the port from a hub. */
const HUB_PID_FILE = join(STATE_DIR, 'hub.pid');
const LOG_FILE = join(STATE_DIR, 'relay.log');
const RELAY_HOME_DIR = join(STATE_DIR, 'relay');

export interface RelayEndpoint {
  /** URL boxes use to reach the relay from inside the container. */
  url: string;
  /** URL host-side processes (the CLI itself) use. */
  hostUrl: string;
  port: number;
}

/**
 * The relay's URLs at the CURRENTLY resolved port (`relay.port`, seeded into
 * `relayPort()` at CLI startup). Built per call rather than frozen at import so
 * a configured port is honoured — the module constant this replaced is exactly
 * why `relay.port` did nothing.
 */
export function relayEndpoint(): RelayEndpoint {
  const port = relayPort();
  return {
    // host.docker.internal is the Docker Desktop / OrbStack-supplied alias for
    // the host's loopback as seen from inside a container. The corresponding
    // `--add-host=host.docker.internal:host-gateway` flag in runBox makes the
    // resolution work on Linux native Docker too.
    url: `http://host.docker.internal:${String(port)}`,
    hostUrl: `http://127.0.0.1:${String(port)}`,
    port,
  };
}

export interface EnsureRelayOptions {
  onLog?: (line: string) => void;
}

/**
 * Idempotently bring up the host relay. Spawns the bundled `agentbox-relay`
 * bin as a detached node process bound to `0.0.0.0:<relayPort()>` (so boxes can
 * reach it via host.docker.internal, and the CLI via 127.0.0.1). Best-effort:
 * failures throw and the caller treats it as "relay not reachable".
 *
 * NOTE for callers that report to a user: several paths here return an endpoint
 * WITHOUT a relay process of ours running — an incumbent reused, a hub serving
 * the port, or a live pid whose /healthz stays silent. Returning is therefore
 * not proof of liveness; `agentbox relay start` re-checks with
 * {@link getRelayStatus} before it claims success.
 *
 * If a legacy relay container from a previous version of agentbox is still
 * around, it's removed first so its bound DNS name doesn't shadow the new
 * host process for any old boxes that happen to still be running.
 */
export async function ensureRelay(opts: EnsureRelayOptions = {}): Promise<RelayEndpoint> {
  const log = opts.onLog ?? (() => {});
  // On a deployed control box the relay IS the container's hub: reuse it in
  // whatever version it runs, and never reclaim it or spawn a second one.
  if (isDeployedHubProcess()) {
    adoptDeployedHubPort();
    if (!(await pingHealthz(500))) {
      log(
        `the control box's hub is not answering on :${String(relayPort())} — not starting another`,
      );
    }
    return relayEndpoint();
  }
  await mkdir(STATE_DIR, { recursive: true });

  // Migration: kill the old in-docker relay if it's around. The host process
  // wants the same port; the container did NOT publish to the host, so there
  // is no actual port collision. We still remove it to avoid confusion (it'd
  // show up in `docker ps -a` forever otherwise).
  if (await containerExists(RELAY_CONTAINER_NAME)) {
    await removeContainer(RELAY_CONTAINER_NAME);
    log(`removed legacy relay container ${RELAY_CONTAINER_NAME}`);
  }

  const currentVersion = process.env.AGENTBOX_CLI_VERSION;
  const health = await fetchHealthz(500);
  if (health !== null) {
    // A relay is answering on the port. Reuse it unless it's either incapable
    // (no AGENTBOX_CLI_ENTRY → 64s every cp/download/checkpoint for its whole
    // lifetime, undetectable by bare liveness) or version-mismatched (spawned
    // by a different agentbox install — e.g. a stale npx cache entry — so its
    // code may not match this CLI). See shouldReclaimForVersion for the gates.
    if (!shouldReclaimForVersion(health, currentVersion)) {
      return relayEndpoint();
    }
    // The incumbent is a HUB, not a lean relay (the hub embeds this same relay
    // daemon and adds the UI). Replacing it with a bare relay would drop the UI
    // and start a takeover war: `ensureHub` evicts a lean relay on sight, so the
    // next hub-touching command puts the hub back and kills this relay, forever.
    // Every eviction SIGTERMs the queue loop mid-job, which is how a queued `-i`
    // job never reaches `running`. Hand off instead — `ensureHub` restarts the
    // hub at the right version. (No recursion: ensureHub never calls back here.)
    if (health.ui === true) {
      log(
        `a hub from agentbox ${health.version ?? '?'} holds :${String(relayPort())} but this CLI is ` +
          `${currentVersion ?? '?'} — restarting the hub rather than replacing it with a relay`,
      );
      await ensureHub({ onLog: log });
      return relayEndpoint();
    }
    if (health.cliEntry === false) {
      log(
        'relay is alive but lacks AGENTBOX_CLI_ENTRY (cp/download/checkpoint would fail) — reclaiming',
      );
    } else {
      log(
        `relay was spawned by agentbox ${health.version ?? '?'} but this CLI is ` +
          `${currentVersion ?? '?'} — reclaiming to keep the relay version-consistent`,
      );
    }
    await reclaimRelay(health.pid, log);
    // fall through to a fresh spawn below
  } else {
    const existingPid = await readPidFile();
    if (existingPid !== null && (await processAlive(existingPid))) {
      // Pid exists but healthz isn't responding yet — give it a beat to finish
      // startup. If it stays unresponsive, leave it alone (someone might be
      // debugging it) and let downstream POSTs fail as best-effort.
      for (let i = 0; i < 10; i++) {
        if (await pingHealthz(300)) return relayEndpoint();
        await delay(200);
      }
      log(`relay pid ${String(existingPid)} alive but /healthz unresponsive — proceeding anyway`);
      return relayEndpoint();
    }
    if (existingPid !== null) {
      await unlink(PID_FILE).catch(() => {});
    }
  }

  // Prefer a stable ~/.agentbox/relay/<version>/ home so the long-lived relay's
  // code (and the CLI entry it shells back into) survive npx cache GC. Falls
  // back to the bundle-relative resolvers in dev / on any staging failure.
  const staged = await stageRelayHome(currentVersion ?? '', log).catch(() => null);
  const relayBin = staged?.relayBin ?? resolveRelayBin();
  // The relay shells back into this CLI entry for the cp / download /
  // checkpoint host actions (it only knows the box id; the CLI resolves the
  // rest). Resolve it BEFORE spawning and fail loud if missing: a relay
  // without it answers /healthz fine but 64s every such action, and the
  // capability gate above would just keep reclaiming + respawning it. A null
  // here almost always means the CLI dist is mid-rebuild — surface that
  // instead of producing a half-working relay.
  const cliEntry = staged?.cliEntry ?? resolveCliEntry();
  if (cliEntry === null) {
    throw new Error(
      'cannot start the host relay: agentbox CLI entry not found ' +
        '(is the build complete / dist present?). Set AGENTBOX_CLI_ENTRY to override.',
    );
  }
  return spawnRelay(relayBin, cliEntry, log);
}

/**
 * Stop a relay we don't want to reuse (missing AGENTBOX_CLI_ENTRY, or spawned by
 * a different agentbox version) so a fresh one can take the port. Tries the pid
 * the relay reported via /healthz first, then the pidfile pid. Fails loud if the
 * port is still held afterward — a silent "couldn't reclaim" would just resurrect
 * the original broken-relay bug.
 */
async function reclaimRelay(
  reportedPid: number | undefined,
  log: (line: string) => void,
): Promise<void> {
  const pidFromFile = await readPidFile();
  const seen = new Set<number>();
  for (const pid of [reportedPid, pidFromFile]) {
    if (typeof pid !== 'number' || pid <= 0 || seen.has(pid)) continue;
    seen.add(pid);
    if (!(await processAlive(pid))) continue;
    log(`stopping crippled relay pid ${String(pid)}`);
    await killPid(pid);
  }
  await unlink(PID_FILE).catch(() => {});
  // Whoever takes the port owns it. Leaving the loser's pidfile behind makes the
  // other side's `status` report a dead pid as running — which is exactly how
  // this bug got diagnosed against the wrong log.
  await unlink(HUB_PID_FILE).catch(() => {});
  // Confirm the port actually freed; if a relay still answers we'd reuse the
  // broken one again on the next call. Surface it rather than loop silently.
  if (await pingHealthz(300)) {
    throw new Error(
      `a relay is still listening on :${String(relayPort())} and could not be ` +
        `stopped (reported pid ${String(reportedPid ?? 'unknown')}); kill it manually and retry`,
    );
  }
}

/**
 * Spawn the detached relay process wired with AGENTBOX_CLI_ENTRY (cp / download
 * / checkpoint shell back into it) and AGENTBOX_CLOUD_BACKENDS (the CLI bundle's
 * built-in cloud backends, which the relay's own bundle can't carry), then wait
 * for it to come up.
 *
 * The `existsSync` gate keeps a layout without that second entry — a stale
 * relay home, or an `AGENTBOX_CLI_ENTRY` override pointing somewhere else —
 * degrading to the relay's legacy resolution instead of a hard failure.
 */
async function spawnRelay(
  relayBin: string,
  cliEntry: string,
  log: (line: string) => void,
): Promise<RelayEndpoint> {
  const logFd = openSync(LOG_FILE, 'a');
  const cloudBackends =
    process.env.AGENTBOX_CLOUD_BACKENDS ?? join(dirname(cliEntry), 'cloud-backends.js');
  const child = spawn(
    process.execPath,
    [relayBin, 'serve', '--port', String(relayPort()), '--host', '0.0.0.0'],
    {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        AGENTBOX_CLI_ENTRY: cliEntry,
        ...(existsSync(cloudBackends) ? { AGENTBOX_CLOUD_BACKENDS: cloudBackends } : {}),
      },
    },
  );
  child.unref();
  // Note when the child dies before it ever answers /healthz — almost always a
  // bind failure (EADDRINUSE) whose message the child has already written to
  // LOG_FILE. Surfacing that beats making the user wait out the full timeout and
  // then go read the log by hand. Mirrors spawnHub.
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  child.on('exit', (code, signal) => {
    exit = { code, signal };
  });
  if (typeof child.pid === 'number') {
    await writeFile(PID_FILE, String(child.pid), 'utf8');
    log(`spawned relay host process (pid ${String(child.pid)}, port ${String(relayPort())})`);
  }

  const ep = relayEndpoint();
  for (let i = 0; i < 25; i++) {
    // fetchHealthz, NOT pingHealthz: it validates the response BODY, so an
    // unrelated service that happens to 2xx on /healthz can't be mistaken for
    // our relay. A bare 2xx check is exactly how a foreign process holding the
    // port read as a healthy relay while our own child was dead.
    if ((await fetchHealthz(300)) !== null) {
      log(`relay reachable on ${ep.hostUrl}`);
      return ep;
    }
    if (exit !== null) {
      await unlink(PID_FILE).catch(() => {});
      // Let the child flush its last stderr line into the log before we tail it.
      await delay(150);
      throw new Error(
        await relayStartupError(`relay process exited (${describeExit(exit)}) during startup`),
      );
    }
    await delay(200);
  }
  await unlink(PID_FILE).catch(() => {});
  throw new Error(
    await relayStartupError(`relay did not become reachable on ${ep.hostUrl} within 5s`),
  );
}

function describeExit(exit: { code: number | null; signal: NodeJS.Signals | null }): string {
  if (exit.signal !== null) return `killed by ${exit.signal}`;
  return `exit code ${String(exit.code ?? 'unknown')}`;
}

/**
 * Build a startup-failure message with the tail of the relay log inlined, and —
 * when the port is held by something that is NOT an agentbox relay — name that
 * collision and the way out of it. That case (an unrelated local service on the
 * port) is the one that reads as a flaky relay rather than a port conflict,
 * because the box's RPCs then reach the other service and get its errors back.
 */
async function relayStartupError(headline: string): Promise<string> {
  const parts = [headline];
  if (await portIsOccupied(300)) {
    parts.push(
      `\nport ${String(relayPort())} is held by a process that is not an agentbox relay. ` +
        `Free it, or move the relay with \`agentbox config set relay.port <port> --global\` ` +
        `(then \`agentbox relay restart\`).`,
    );
  }
  const tail = await tailFile(LOG_FILE, 20);
  parts.push(tail ? `\n--- last lines of ${LOG_FILE} ---\n${tail}` : `\nsee ${LOG_FILE}`);
  return parts.join('');
}

/** Last `maxLines` non-empty lines of a file, or '' when unreadable/empty. */
async function tailFile(file: string, maxLines: number): Promise<string> {
  try {
    const lines = (await readFile(file, 'utf8')).split('\n').filter((l) => l.trim().length > 0);
    return lines.slice(-maxLines).join('\n');
  } catch {
    return '';
  }
}

/**
 * Locate the `agentbox-relay` bin spawned as a child process. Layouts:
 *   0. env override: `AGENTBOX_RELAY_BIN`
 *   1. bundled CLI (dev + published `agent-box`): this module is bundled into
 *      the CLI at `<root>/dist/index.js`, the stage step puts the bin at
 *      `<root>/runtime/relay/bin.cjs` (sibling of dist/ in both layouts)
 *   2. legacy workspace: `<repo>/packages/sandbox-docker/dist` ↔ `<repo>/packages/relay/dist/bin.cjs`
 *   3. legacy externalized install: `<...>/node_modules/@agentbox/relay/dist/bin.cjs`
 */
export function resolveRelayBin(): string {
  const override = process.env.AGENTBOX_RELAY_BIN;
  if (override && existsSync(override)) return override;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..', 'runtime', 'relay', 'bin.cjs'),
    resolve(here, '..', '..', 'relay', 'dist', 'bin.cjs'),
    resolve(here, '..', '..', '..', '@agentbox', 'relay', 'dist', 'bin.cjs'),
    resolve(here, '..', '..', 'node_modules', '@agentbox', 'relay', 'dist', 'bin.cjs'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(`could not locate @agentbox/relay bin; tried:\n  ${candidates.join('\n  ')}`);
}

interface StagedRelay {
  relayBin: string;
  cliEntry: string;
}

/**
 * Stage the relay's code into a stable `~/.agentbox/relay/<version>/` home so
 * the long-lived relay process AND the `AGENTBOX_CLI_ENTRY` it shells back into
 * for cp/download/checkpoint/git-push don't depend on the volatile npx cache
 * path (`~/.npm/_npx/<hash>/...`), which can be garbage-collected while the
 * relay is still alive — host actions fire even when no foreground CLI is
 * running, so a vanished entry path would break them.
 *
 * Copies the CLI package tree (`dist/` + `runtime/` + `share/`) PLUS the
 * externalized npm deps (`node_modules/`): the CLI bundle is not self-contained
 * (apps/cli/tsup.config.ts keeps commander/execa/@daytona/sdk/... external).
 * The staged tree mirrors the package layout exactly, so the bundled entry's
 * own sibling-relative resolvers and its external `require`s all resolve inside
 * the home.
 *
 * Returns null (caller falls back to the bundle-relative resolvers, unchanged)
 * when the version is dev/empty, an `AGENTBOX_RELAY_BIN`/`AGENTBOX_CLI_ENTRY`
 * override is set, the layout/dep root can't be resolved, or any copy fails.
 */
async function stageRelayHome(
  version: string,
  log: (line: string) => void,
): Promise<StagedRelay | null> {
  // Dev is a moving target ('0.0.0-dev' regardless of code) — pinning it would
  // serve a stale bundle. Overrides must flow through untouched.
  if (!version || version === '0.0.0-dev') return null;
  if (process.env.AGENTBOX_RELAY_BIN || process.env.AGENTBOX_CLI_ENTRY) return null;

  const cliRoot = findCliRoot(dirname(fileURLToPath(import.meta.url)));
  if (cliRoot === null) return null;

  const homeDir = join(RELAY_HOME_DIR, version);
  const stagedEntry = join(homeDir, 'dist', 'index.js');
  const stagedBin = join(homeDir, 'runtime', 'relay', 'bin.cjs');
  // Warm path: already staged for this version → two existsSync checks, no I/O.
  if (existsSync(stagedEntry) && existsSync(stagedBin)) {
    return { relayBin: stagedBin, cliEntry: stagedEntry };
  }

  const nodeModules = resolveDepRoot(join(cliRoot, 'dist', 'index.js'));
  if (nodeModules === null) return null;

  // Stage into a per-pid tmp dir then atomic-rename, so a crash mid-copy never
  // leaves a homeDir that passes the existsSync gate above but is incomplete.
  const tmpDir = `${homeDir}.tmp-${String(process.pid)}`;
  try {
    await mkdir(RELAY_HOME_DIR, { recursive: true });
    await rm(tmpDir, { recursive: true, force: true });
    await mkdir(tmpDir, { recursive: true });
    for (const sub of ['dist', 'runtime', 'share']) {
      const src = join(cliRoot, sub);
      if (existsSync(src)) await cp(src, join(tmpDir, sub), { recursive: true });
    }
    // dereference so a symlinked dep tree (rare in published installs) lands as
    // real files in the portable home.
    await cp(nodeModules, join(tmpDir, 'node_modules'), { recursive: true, dereference: true });
    await rm(homeDir, { recursive: true, force: true });
    await rename(tmpDir, homeDir);
  } catch (err) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    // A concurrent invocation may have won the rename onto homeDir; if the home
    // is complete now, use it. Otherwise fall back to bundle-relative resolvers.
    if (existsSync(stagedEntry) && existsSync(stagedBin)) {
      return { relayBin: stagedBin, cliEntry: stagedEntry };
    }
    log(
      `relay home staging failed (${err instanceof Error ? err.message : String(err)}); using bundle paths`,
    );
    return null;
  }

  log(`staged relay home for ${version} at ${homeDir}`);
  await gcOldRelayHomes(version).catch(() => {});
  return { relayBin: stagedBin, cliEntry: stagedEntry };
}

/**
 * Walk up from the bundled module dir to the CLI package root (the dir holding
 * `dist/index.js` next to `runtime/`). The module is bundled into the CLI's
 * dist/, so it sits one level under the root (chunked builds keep it in dist/).
 */
function findCliRoot(moduleDir: string): string | null {
  for (const root of [resolve(moduleDir, '..'), resolve(moduleDir, '..', '..')]) {
    if (
      existsSync(join(root, 'dist', 'index.js')) &&
      existsSync(join(root, 'runtime', 'relay', 'bin.cjs'))
    ) {
      return root;
    }
  }
  return null;
}

/**
 * Locate the flat `node_modules` dir the externalized CLI deps resolve from.
 * Uses commander (a guaranteed external dep) as the probe and ascends to its
 * enclosing node_modules — handles npm/npx hoisting where the deps live above
 * the package dir.
 *
 * Returns null for a non-flat (pnpm) store: there the probe resolves into a
 * `.pnpm/<pkg>/node_modules` path, and a wholesale recursive copy of that would
 * silently miss transitive deps and produce a broken staged CLI entry. Only a
 * flat npm/npx tree — the actual npx-cache scenario this staging targets — is
 * safe to copy. A pnpm workspace dev tree falls back to bundle-relative paths
 * (current behavior, no regression).
 */
function resolveDepRoot(fromFile: string): string | null {
  try {
    const req = createRequire(fromFile);
    // Resolve the package MAIN, not '<pkg>/package.json' — modern packages with
    // an `exports` map (commander included) block deep package.json resolution
    // with ERR_PACKAGE_PATH_NOT_EXPORTED. The main always resolves.
    const main = req.resolve('commander');
    if (main.includes(`${sep}.pnpm${sep}`)) return null;
    const marker = `${sep}node_modules${sep}`;
    const idx = main.lastIndexOf(marker);
    if (idx === -1) return null;
    const nm = main.slice(0, idx + marker.length - 1); // ".../node_modules"
    return existsSync(join(nm, 'commander')) ? nm : null;
  } catch {
    return null;
  }
}

/** Remove stale relay homes (other versions + leftover .tmp dirs), keeping the current version. */
async function gcOldRelayHomes(keepVersion: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(RELAY_HOME_DIR);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === keepVersion) continue;
    await rm(join(RELAY_HOME_DIR, name), { recursive: true, force: true }).catch(() => {});
  }
}

export interface StopRelayResult {
  /** True when a live relay process was signalled (and the pidfile cleared). */
  stopped: boolean;
  /** The pid that was found in the pidfile, if any. */
  pid: number | null;
}

/**
 * Stop the host relay process and clear its pidfile. SIGTERM first, then
 * SIGKILL if it's still alive after a short grace period. Idempotent: a
 * missing/stale pidfile is not an error (returns `{ stopped: false }`).
 *
 * Used by `agentbox update` to reload the relay; the next box command brings
 * it back via {@link ensureRelay} (running the freshly-installed bin).
 */
export async function stopRelay(): Promise<StopRelayResult> {
  refuseOnDeployedHub('stop the relay');
  const pid = await readPidFile();
  if (pid === null) {
    return { stopped: false, pid: null };
  }
  if (!(await processAlive(pid))) {
    await unlink(PID_FILE).catch(() => {});
    return { stopped: false, pid };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // already gone between the liveness check and the signal
  }
  for (let i = 0; i < 20; i++) {
    if (!(await processAlive(pid))) break;
    await delay(100);
  }
  if (await processAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // best-effort
    }
  }
  await unlink(PID_FILE).catch(() => {});
  return { stopped: true, pid };
}

export interface RelayStatus {
  /** True when /healthz responded with a 2xx. */
  running: boolean;
  /** Pidfile contents (null when missing/unparseable). */
  pid: number | null;
  /** Signal-0 probe on `pid` (false when `pid` is null). */
  pidAlive: boolean;
  /** Configured port (same value as endpoint.port). */
  port: number;
  /** URLs boxes / host-side callers use to reach the relay. */
  endpoint: RelayEndpoint;
  /** Parsed /healthz body; null when the relay isn't responding. */
  health: {
    boxes: number;
    events: number;
    version?: string;
    commit?: string;
    /**
     * True when a HUB (relay + Next UI in one process) is what answers here.
     * Then there is no lean relay process at all, and no `relay.pid` — callers
     * that report to a user must say "hub", not "relay".
     */
    ui?: boolean;
  } | null;
  /** Absolute path to the pidfile. */
  pidFile: string;
  /** Absolute path to the process log. */
  logFile: string;
}

/**
 * Read-only snapshot of the host relay's liveness. Combines the two probes the
 * lifecycle code uses internally: pidfile + signal-0 + a short /healthz GET.
 * Three terminal states callers care about:
 *   - running: true                       — healthz ok
 *   - running: false, pidAlive: true      — zombie (process up, healthz silent)
 *   - running: false, pidAlive: false     — truly down
 */
export async function getRelayStatus(): Promise<RelayStatus> {
  const fromFile = await readPidFile();
  const health = await fetchHealthz(300);
  // Fall back to the pid /healthz reports: when the HUB holds the port there is
  // no relay pidfile (whoever takes the port clears the loser's), and a bare `?`
  // reads as "we lost it" rather than "the hub is serving this".
  const pid = fromFile ?? health?.pid ?? null;
  const pidAlive = pid !== null && (await processAlive(pid));
  return {
    running: health !== null,
    pid,
    pidAlive,
    port: relayPort(),
    endpoint: relayEndpoint(),
    health:
      health === null
        ? null
        : {
            boxes: health.boxes,
            events: health.events,
            version: health.version,
            commit: health.commit,
            ui: health.ui,
          },
    pidFile: PID_FILE,
    logFile: LOG_FILE,
  };
}

async function readPidFile(): Promise<number | null> {
  try {
    const text = await readFile(PID_FILE, 'utf8');
    const pid = Number.parseInt(text.trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function generateRelayToken(): string {
  return randomBytes(32).toString('hex');
}

export interface RegisterBoxArgs {
  boxId: string;
  token: string;
  name: string;
  /**
   * Sandbox backend. Defaults to 'docker'. 'cloud' tells the host relay to
   * spawn a `CloudBoxPoller` for this box (which requires `previewUrl` +
   * `bridgeToken` to be set).
   */
  kind?: 'docker' | 'cloud';
  /**
   * For cloud boxes: which cloud backend to drive (e.g. 'daytona'). The
   * relay's executor lazy-imports `@agentbox/sandbox-{backend}` to do
   * host-only RPCs like git push.
   */
  backend?: string;
  /** Docker container name; lets the relay `docker pause` the box for auto-pause. */
  containerName?: string;
  /** ISO-8601 box-creation time (BoxRecord.createdAt); auto-pause tie-break. */
  createdAt?: string;
  /**
   * 1-based per-project box index. Forwarded so the relay's status-store
   * builds the same `<id>-<n>-<mnemonic>` dir segment the host's
   * `boxRunDirFor` uses. Absent for legacy boxes.
   */
  projectIndex?: number;
  /**
   * Subset of BoxRecord.gitWorktrees the relay needs to dispatch git RPCs.
   * Empty/omitted for boxes without git repos.
   */
  worktrees?: GitWorktreeRecord[];
  /** Required for `kind === 'cloud'`: preview URL of the in-sandbox relay's `/bridge/*`. */
  previewUrl?: string;
  /** Provider-proxy token for `previewUrl` (Daytona `x-daytona-preview-token`). */
  previewToken?: string;
  /** Required for `kind === 'cloud'`: bearer for the in-sandbox relay's `/bridge/*`. */
  bridgeToken?: string;
  /**
   * Mirrors `box.autoApproveHostActions`. When true the relay auto-resolves
   * this box's host-action confirms (git push, cp, gh writes, …) to `y`
   * without a prompt, recording each bypass as a relay event.
   */
  autoApproveHostActions?: boolean;
  /**
   * Mirrors `box.autoApproveSafeHostActions` (default true). When not `false`,
   * the SAFE subset of host actions auto-resolves without a prompt. Absent →
   * enabled; only an explicit `false` restores the always-prompt behavior.
   */
  autoApproveSafeHostActions?: boolean;
  /** Library skill selection from the create flags (`BoxRecord.skills`). */
  skills?: SkillSelection;
  /** Library MCP server selection from the create flags (`BoxRecord.mcp`). */
  mcp?: SkillSelection;
  /** See `CreateBoxRequest.tenant` in @agentbox/core. */
  tenant?: TenantScope;
  /** Whose box it is and who asked (`BoxRecord.ownerUserId`); the relay keeps the first. */
  ownerUserId?: string;
  createdByUserId?: string;
  triggeredByUserId?: string;
  /**
   * The box repo's origin remote URL. The hosted control plane resolves
   * owner/repo from this when leasing a GitHub-App push token. Absent for
   * boxes without a git origin.
   */
  originUrl?: string;
  /**
   * The host folder the box was seeded from, when it is not
   * `worktrees[0].hostMainRepo` (a cloud box registers no worktrees). Decides
   * whether this machine is recorded as the box's origin machine.
   */
  workspacePath?: string;
  /** Repo key computed by the requesting machine (CreateBoxRequest.repoKey), or the record's. */
  repoKey?: string;
  /**
   * The origin stamp a re-registration carries from the record
   * (`registrationFromRecord`). When set it is sent as is instead of stamping
   * this machine.
   */
  originMachineId?: string;
  originMachineLabel?: string;
  originFolder?: string;
  /** The PC the box is built for (CreateBoxRequest.requester). */
  requester?: { machineId: string; label?: string; folder?: string };
  /** The multi-repo project a hub built the box for (`BoxRecord.projectId`). */
  projectId?: string;
  /**
   * The agent the box was created for. The relay's `agents.list` hands a
   * `surface: 'service'` agent's units only to a box that runs it; a
   * registration without this gets none. An existing box re-registers with
   * `registrationFromRecord(record)`, or it loses its service agent.
   */
  agent?: string;
  /** Every agent the box runs (`BoxRecord.agents`), so an added one survives a re-register. */
  agents?: string[];
  /** Named LLM account per agent (`BoxRecord.accounts`). */
  accounts?: Record<string, string>;
  /** The hub egress proxy (`BoxRecord.llmProxy`). */
  llmProxy?: LlmProxyRecord;
}

/**
 * Register (or re-register) a box. Returns the repo key and origin stamp it
 * registered with, so a create persists them on the record for every later
 * re-registration (`registrationFromRecord`).
 */
export async function registerBoxWithRelay(args: RegisterBoxArgs): Promise<RegistrationOrigin> {
  const worktrees: BoxWorktree[] = (args.worktrees ?? []).map((w) => ({
    containerPath: w.containerPath,
    hostMainRepo: w.hostMainRepo,
    branch: w.branch,
    ...(w.sanctionedBranch ? { sanctionedBranch: w.sanctionedBranch } : {}),
    ...(w.originUrl ? { originUrl: w.originUrl } : {}),
    ...(w.repoKey ? { repoKey: w.repoKey } : {}),
    ...(w.listed ? { listed: true } : {}),
  }));
  // Only a registration that names the repo stamps where it came from; the
  // relay keeps the first stamp across the many re-registrations that don't.
  // A re-registration from a record sends the stamp the create recorded.
  const origin: RegistrationOrigin = args.originMachineId
    ? {
        ...(args.repoKey ? { repoKey: args.repoKey } : {}),
        originMachineId: args.originMachineId,
        ...(args.originMachineLabel ? { originMachineLabel: args.originMachineLabel } : {}),
        ...(args.originFolder ? { originFolder: args.originFolder } : {}),
      }
    : args.originUrl
      ? await registrationOrigin({
          originUrl: args.originUrl,
          // Only a create names the folder it seeded from; a re-registration
          // (no `workspacePath`) never stamps this machine as the origin.
          folder: args.workspacePath ?? null,
          repoKey: args.repoKey ?? null,
          requester: args.requester ?? null,
        })
      : args.repoKey
        ? { repoKey: args.repoKey }
        : {};
  await adminPost('/admin/register-box', {
    ...origin,
    boxId: args.boxId,
    token: args.token,
    name: args.name,
    kind: args.kind ?? 'docker',
    backend: args.backend,
    containerName: args.containerName,
    createdAt: args.createdAt,
    projectIndex: args.projectIndex,
    worktrees,
    previewUrl: args.previewUrl,
    previewToken: args.previewToken,
    bridgeToken: args.bridgeToken,
    autoApproveHostActions: args.autoApproveHostActions,
    autoApproveSafeHostActions: args.autoApproveSafeHostActions,
    ...(args.skills ? { skills: args.skills } : {}),
    ...(args.mcp ? { mcp: args.mcp } : {}),
    ...(args.tenant ? { tenant: args.tenant } : {}),
    ...ownerStampOf(args),
    originUrl: args.originUrl,
    agent: args.agent,
    ...(args.agents && args.agents.length > 0 ? { agents: args.agents } : {}),
    ...(args.accounts && Object.keys(args.accounts).length > 0 ? { accounts: args.accounts } : {}),
    ...(args.llmProxy ? { llmProxy: args.llmProxy } : {}),
    ...(args.projectId ? { projectId: args.projectId } : {}),
  });
  return origin;
}

export async function forgetBoxFromRelay(boxId: string): Promise<void> {
  try {
    await adminPost('/admin/forget-box', { boxId });
  } catch {
    // best-effort
  }
}

/**
 * Silence a box's host poller without dropping its registration — what a
 * PAUSE wants, where `forgetBoxFromRelay` (which also drops the record and
 * status) would be far too much.
 *
 * Load-bearing on a backend whose paused sandboxes auto-resume on inbound
 * traffic (e2b): the poller long-polls the box's preview URL every ~25s, so a
 * pause that leaves it running is undone within seconds. Measured — an
 * `agentbox stop` on an e2b box read back `running` on every sample until the
 * poller was stopped, after which the pause held.
 *
 * The wake path re-registers the box, which starts a fresh poller, so this
 * needs no restart counterpart.
 */
export async function stopBoxPollerOnRelay(boxId: string): Promise<void> {
  try {
    await adminPost('/admin/stop-poller', { boxId });
  } catch {
    // best-effort — a relay that isn't running has no poller to stop.
  }
}

/**
 * Best-effort: register an informational notice for a box so attached
 * `agentbox claude` footers / the dashboard show it (e.g. a spinner while a
 * checkpoint freezes the box). Returns the notice id, or null when the relay
 * is unreachable / too old to know the route — the caller treats a null id
 * as "nothing to clear later". Never throws: a missing notice must not fail
 * the operation it was decorating.
 */
export async function setRelayNotice(
  boxId: string,
  kind: string,
  message: string,
  ttlMs?: number,
): Promise<string | null> {
  try {
    const body = await adminPostForJson('/admin/notices/set', {
      boxId,
      kind,
      message,
      ...(typeof ttlMs === 'number' ? { ttlMs } : {}),
    });
    const id = (body as { id?: unknown } | null)?.id;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/** Best-effort: clear a notice previously set via {@link setRelayNotice}. */
export async function clearRelayNotice(boxId: string, id: string): Promise<void> {
  try {
    await adminPost('/admin/notices/clear', { boxId, id });
  } catch {
    // best-effort
  }
}

/**
 * Mint a one-time host-initiated token from the host relay, scoped to
 * `(boxId, method, paramsHash)`. The caller passes the returned token to
 * `agentbox-ctl` via `--host-initiated-token`, which forwards it in the RPC
 * params; the relay re-hashes the incoming params and only skips the confirm
 * prompt on a full scope+hash match. Binding to paramsHash prevents a box
 * that harvests the token from agentbox-ctl's argv from replaying it with
 * mutated args (e.g. `--force` on push, modified `--title`/`--body` on PR).
 *
 * The endpoint is loopback-only, so the box cannot mint these directly. If
 * the relay is unreachable / too old to know the route, returns null and the
 * caller falls back to the wrapper-side prompt path.
 *
 * Pass `paramsHash: null` to opt out of params binding (no current call
 * sites do this; the host CLI always binds).
 */
export async function mintHostInitiatedToken(
  boxId: string,
  method: string,
  paramsHash: string | null,
  ttlMs?: number,
): Promise<string | null> {
  try {
    const body = await adminPostForJson('/admin/host-initiated/mint', {
      boxId,
      method,
      paramsHash,
      ...(typeof ttlMs === 'number' ? { ttlMs } : {}),
    });
    const token = (body as { token?: unknown } | null)?.token;
    return typeof token === 'string' && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

async function adminPost(path: string, body: unknown): Promise<void> {
  const json = JSON.stringify(body);
  await new Promise<void>((resolveP, rejectP) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: relayPort(),
        method: 'POST',
        path,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(json).toString(),
        },
        timeout: 3000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) {
            resolveP();
          } else {
            const text = Buffer.concat(chunks).toString('utf8');
            rejectP(new Error(`relay ${path} → ${String(status)}: ${text}`));
          }
        });
      },
    );
    req.on('error', rejectP);
    req.on('timeout', () => {
      req.destroy();
      rejectP(new Error(`relay ${path} timeout`));
    });
    req.write(json);
    req.end();
  });
}

/** Like {@link adminPost} but resolves with the parsed JSON response body. */
async function adminPostForJson(path: string, body: unknown): Promise<unknown> {
  const json = JSON.stringify(body);
  return new Promise<unknown>((resolveP, rejectP) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: relayPort(),
        method: 'POST',
        path,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(json).toString(),
        },
        timeout: 3000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            rejectP(new Error(`relay ${path} → ${String(status)}`));
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolveP(text.length > 0 ? JSON.parse(text) : {});
          } catch (err) {
            rejectP(err instanceof Error ? err : new Error(String(err)));
          }
        });
        res.on('error', rejectP);
      },
    );
    req.on('error', rejectP);
    req.on('timeout', () => {
      req.destroy();
      rejectP(new Error(`relay ${path} timeout`));
    });
    req.write(json);
    req.end();
  });
}

/** A box as `state.json` records it; only `id` and `name` are required. */
export type BoxWithToken = Pick<BoxRecord, 'id' | 'name'> & Partial<BoxRecord>;

/**
 * Whether a rehydrate may hand the relay a cloud box's preview URL and bridge
 * token, which start a `CloudBoxPoller`. Not for a paused or stopped box: its
 * pause stopped the poller on purpose, and a long-poll auto-resumes an E2B box
 * that the keepalive then never re-pauses (it keeps billing). Not for a
 * control-plane box either: the hub that owns it polls it, and a second poller
 * here would compete. Such a box still re-registers (token, agents, repo); its
 * own resume or start registers the preview again.
 */
export function shouldPollOnRehydrate(b: Pick<BoxRecord, 'cloud'>): boolean {
  const state = b.cloud?.lastState;
  if (state === 'paused' || state === 'stopped' || state === 'missing') return false;
  return b.cloud?.topology !== 'control-plane';
}

/**
 * Re-push every known (id, token) to the relay's in-memory registry. Called
 * after `ensureRelay()` so a fresh / restarted relay learns about boxes that
 * were created in a previous CLI invocation — and, for cloud boxes,
 * restarts the host-side `CloudBoxPoller`.
 *
 * Takes the records as `state.json` holds them (cloud fields nested under
 * `cloud`), so every caller, the docker create included, re-registers a cloud
 * box with its backend, preview URL and bridge token.
 */
export async function rehydrateRelayRegistry(boxes: readonly BoxWithToken[]): Promise<void> {
  for (const b of boxes) {
    if (!b.relayToken) continue;
    // A docker box another hub built has no container on this engine, and its
    // relay is that hub's: registering it here (as docker or cloud) only sets
    // this relay up to act on a container it cannot reach.
    if (b.provider === 'docker' && !isLocalDockerBox(b)) continue;
    const kind = b.provider === 'docker' || b.provider === undefined ? 'docker' : 'cloud';
    const poll = kind === 'cloud' && shouldPollOnRehydrate(b);
    try {
      await registerBoxWithRelay({
        boxId: b.id,
        token: b.relayToken,
        name: b.name,
        kind,
        backend: kind === 'cloud' ? (b.cloud?.backend ?? b.provider) : undefined,
        containerName: b.container,
        createdAt: b.createdAt,
        projectIndex: b.projectIndex,
        worktrees: b.gitWorktrees,
        ...(poll
          ? {
              previewUrl: b.cloud?.relayPreviewUrl,
              previewToken: b.cloud?.relayPreviewToken,
              bridgeToken: b.cloud?.bridgeToken,
            }
          : {}),
        autoApproveHostActions: b.autoApproveHostActions,
        autoApproveSafeHostActions: b.autoApproveSafeHostActions,
        // A registration replaces the entry: without these a rehydrate (relay
        // or hub restart, any docker create) dropped the box's added agents (an
        // openclaw gateway is lost on the next ctl start) and its repo (MCP
        // history scope and skill bindings go empty).
        ...registrationFromRecord(b),
      });
    } catch {
      // best-effort
    }
  }
}

export { RELAY_CONTAINER_NAME, RELAY_NETWORK_NAME, RELAY_IMAGE_REF, DEFAULT_RELAY_PORT };
