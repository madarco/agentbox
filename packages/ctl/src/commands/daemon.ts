import { Command } from 'commander';
import { HistoryLoop } from '../history-shipper.js';
import { MemoryLoop } from '../memory-sync.js';
import { registerBoxMcp } from '../mcp-register.js';
import { registerSkillsManifests } from '../skills-manifest.js';
import { fetchMcpServers } from '../mcp-servers/launch.js';
import { describeSkillsSync, syncBoxSkills } from '../skills-sync.js';
import { DEFAULT_BOX_RELAY_PORT, startRelayServer, type RelayServerHandle } from '@agentbox/relay';
import { loadConfig, type CtlConfig } from '../config.js';
import { mergeAgentUnits, type AgentUnits } from '../agent-units.js';
import { writeRelayEnvFile } from '../relay-env.js';
import { selectInBoxTransport } from './in-box-transport.js';
import { startCodexScraper, type CodexScraperHandle } from '../codex-scraper.js';
import { startClaudeScraper, type ClaudeScraperHandle } from '../claude-scraper.js';
import { Supervisor } from '../supervisor.js';
import {
  fetchWatchList,
  fetchWatchListWithRetry,
  type AgentRenderDescriptor,
} from '../agent-registry.js';
import { startServer } from '../socket.js';
import { StatusReporter } from '../status-reporter.js';
import { ResourceSampler } from '../resource-sampler.js';
import { OOM_GUARD_SUPPORTED, OomGuard } from '../oom-guard.js';
import { CredentialsWatcher } from '../credentials-watcher.js';
import { ToolLinksWatcher } from '../tool-links-watcher.js';
import { startBoxRelayForwarder, type BoxRelayForwarderHandle } from '../box-relay-forwarder.js';
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_LOG_DIR,
  DEFAULT_STATE_DIR,
  DEFAULT_SOCKET_PATH,
} from '../types.js';

function resolveBoxRelayPort(): number {
  const raw = process.env.AGENTBOX_BOX_RELAY_PORT;
  if (raw === undefined || raw.length === 0) return DEFAULT_BOX_RELAY_PORT;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1 || n > 65535) {
    process.stderr.write(
      `agentbox-ctl: AGENTBOX_BOX_RELAY_PORT=${raw} is not a valid port; falling back to ${String(DEFAULT_BOX_RELAY_PORT)}\n`,
    );
    return DEFAULT_BOX_RELAY_PORT;
  }
  return n;
}

interface DaemonOptions {
  socket: string;
  config: string;
  logDir: string;
  stateDir: string;
  workspace: string;
}

export const daemonCommand = new Command('daemon')
  .description('Run the agentbox-ctl supervisor in the foreground')
  .option('--socket <path>', 'unix socket path', DEFAULT_SOCKET_PATH)
  .option('--config <path>', 'path to agentbox.yaml', DEFAULT_CONFIG_PATH)
  .option('--log-dir <path>', 'where per-service log files are written', DEFAULT_LOG_DIR)
  .option('--state-dir <path>', 'where run_once task markers are written', DEFAULT_STATE_DIR)
  .option('--workspace <path>', 'cwd for service processes', '/workspace')
  .action(async (opts: DaemonOptions) => {
    /**
     * What `agents.list` contributed, and the two things that read it back.
     *
     * Mutable module-local state rather than a re-fetch: a plain `reload`
     * re-folds the SAME units it already applied, without going back to the
     * host. `reload --agents` (an agent added to a running box) re-asks first.
     */
    let agentUnits: readonly AgentUnits[] = [];
    /** Set once the credential watcher exists; `reload --agents` folds through it. */
    let applyWatch: (watch: Awaited<ReturnType<typeof fetchWatchList>>) => void = (watch) => {
      agentUnits = watch.units;
      agentRenders = watch.renders;
    };
    let agentRenders: readonly AgentRenderDescriptor[] = [];
    const warn = (m: string): void => void process.stderr.write(`agentbox-ctl: warning: ${m}\n`);
    /** Read the workspace yaml, then fold in whatever the agents contributed. */
    const buildConfig = async (): Promise<CtlConfig> => {
      const base = await loadConfig(opts.config, {
        extraTopLevelKeys: agentRenders.map((r) => r.overlayKey),
      });
      // Unknown keys never block startup — an older box image must still boot on
      // a workspace whose agentbox.yaml uses keys a newer CLI added.
      for (const w of base.warnings) warn(w);
      return mergeAgentUnits(base, agentUnits, warn);
    };

    const cfg = await buildConfig();
    // Cloud backends that can't expose port 80 (Vercel) set AGENTBOX_WEB_PROXY_PORT
    // so the WebProxy binds a reachable non-privileged port. Unset → default 80.
    const webProxyPort = Number(process.env.AGENTBOX_WEB_PROXY_PORT) || undefined;
    const sup = new Supervisor({
      workspace: opts.workspace,
      logDir: opts.logDir,
      stateDir: opts.stateDir,
      webProxyPort,
    });
    await sup.init(cfg);
    const reporter = new StatusReporter({
      supervisor: sup,
      relay: sup.relayClient,
      boxId: process.env.AGENTBOX_BOX_ID ?? '',
      sampler: new ResourceSampler(),
    });
    reporter.start();

    // Keep the agent, its tmux server and ctl alive through an OOM: the kernel
    // must pick a build or test. AGENTBOX_OOM_GUARD=0 turns it off.
    const oomGuard =
      process.env.AGENTBOX_OOM_GUARD === '0' || !OOM_GUARD_SUPPORTED
        ? null
        : new OomGuard({
            agents: () => reporter.watchedSessions().map((w) => w.agent),
            // A service agent (openclaw) is one of ctl's own units: without this
            // it would be raised to +500 with the builds.
            agentServices: () =>
              agentUnits.flatMap((u) =>
                u.services.flatMap((s) => {
                  const pid = sup.get(s.name)?.getStatus().pid;
                  return pid ? [{ agent: u.agent, pid }] : [];
                }),
              ),
            log: (line) => process.stderr.write(`agentbox-ctl: ${line}\n`),
          });
    try {
      oomGuard?.start();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`agentbox-ctl: oom guard failed to start: ${msg}\n`);
    }

    // Fan refreshed agent credentials out through the host relay (claude's
    // OAuth refresh rotates the refresh token, invalidating every other copy).
    // AGENTBOX_CREDENTIAL_SYNC=0 is the wire form of box.credentialSync=false.
    // Constructed AFTER the forwarder is listening — see below.
    let credentialsWatcher: CredentialsWatcher | null = null;

    // Reconcile the per-tool shim symlinks with the host's grants ONCE at
    // startup — the case a push cannot cover (this box was paused, or did not
    // exist, when the grant changed). After that the host runs
    // `agentbox-ctl tool relink` here on every `agentbox tools add/rm`.
    const toolLinks = new ToolLinksWatcher({
      onChange: (added, removed, conflicts) => {
        if (added.length) {
          process.stdout.write(`agentbox-ctl: host tools linked: ${added.join(', ')}\n`);
        }
        if (removed.length) {
          process.stdout.write(`agentbox-ctl: host tools unlinked: ${removed.join(', ')}\n`);
        }
        if (conflicts.length) {
          process.stderr.write(
            `agentbox-ctl: host tools NOT linked (a real binary owns the name): ${conflicts.join(', ')}\n`,
          );
        }
      },
    });

    // Codex's JSON-hook firing is unreliable in 0.134.0 (see
    // packages/sandbox-docker/scripts/agentbox-codex-hooks.json header). Run a
    // cheap tmux-pane scraper as the actual state-reporting mechanism. Cost
    // is one `tmux capture-pane -p` per second; no-ops when no codex session.
    let codexScraper: CodexScraperHandle | null = null;
    try {
      codexScraper = startCodexScraper({ reporter });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`agentbox-ctl: codex scraper failed to start: ${msg}\n`);
    }

    // Promote-only safety net for Claude: if its hooks miss a prompt (MCP
    // dialogs, a dropped Notification hook), the tmux pane shows it — flip a
    // stuck `working`→`waiting` so `agent wait-for input-needed` still wakes.
    let claudeScraper: ClaudeScraperHandle | null = null;
    try {
      claudeScraper = startClaudeScraper({ reporter });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`agentbox-ctl: claude scraper failed to start: ${msg}\n`);
    }

    const server = await startServer({
      socketPath: opts.socket,
      supervisor: sup,
      logDir: opts.logDir,
      configPath: opts.config,
      reporter,
      reloadConfig: buildConfig,
      refreshAgents: async () => {
        const watch = await fetchWatchList();
        if (watch.source !== 'host') {
          throw new Error(
            `agents.list ${watch.source === 'timeout' ? 'timed out' : 'unavailable'}; agent units unchanged`,
          );
        }
        applyWatch(watch);
      },
    });

    process.stdout.write(`agentbox-ctl: listening on ${opts.socket}\n`);
    process.stdout.write(
      `agentbox-ctl: ${String(cfg.services.length)} service(s), ${String(cfg.tasks.length)} task(s) configured\n`,
    );

    // The in-box ctl client always posts to http://127.0.0.1:<boxRelayPort>
    // (default 8788) so the env contract is symmetric across providers.
    // - cloud sandboxes: embed a real `mode: 'box'` relay so the host's
    //   CloudBoxPoller can long-poll /bridge/* for queued host-only RPCs.
    // - docker sandboxes: bind a small forwarder that proxies to the host
    //   relay at host.docker.internal:8787. This frees :8787 inside the
    //   box for a nested agentbox CLI to claim (dog-fooding).
    // Bind failures are contained: the supervisor keeps running and the
    // in-box client surfaces a clear "no relay configured" error.
    const boxRelayPort = resolveBoxRelayPort();
    let inBoxRelay: RelayServerHandle | null = null;
    let inBoxForwarder: BoxRelayForwarderHandle | null = null;
    const transport = selectInBoxTransport(process.env);
    if (transport.kind === 'box') {
      const bridgeToken = process.env.AGENTBOX_BRIDGE_TOKEN ?? '';
      const boxId = process.env.AGENTBOX_BOX_ID ?? '';
      const boxName = process.env.AGENTBOX_BOX_NAME ?? boxId;
      const boxToken = process.env.AGENTBOX_RELAY_TOKEN ?? '';
      if (bridgeToken.length === 0 || boxId.length === 0 || boxToken.length === 0) {
        process.stderr.write(
          'agentbox-ctl: AGENTBOX_BOX_KIND=cloud but AGENTBOX_BRIDGE_TOKEN / AGENTBOX_BOX_ID / AGENTBOX_RELAY_TOKEN unset; skipping in-sandbox relay\n',
        );
      } else {
        try {
          // Bind 0.0.0.0 so the Daytona preview proxy can reach /bridge/*
          // from outside the sandbox; in-box clients still reach it on
          // 127.0.0.1 via AGENTBOX_RELAY_URL.
          inBoxRelay = await startRelayServer({
            port: boxRelayPort,
            host: '0.0.0.0',
            mode: 'box',
            bridgeToken,
            logger: (line) => process.stdout.write(`relay(box): ${line}\n`),
          });
          // Register this box in the in-sandbox relay's BoxRegistry so its
          // own /events and /rpc bearer checks find the token.
          inBoxRelay.registry.register({
            boxId,
            token: boxToken,
            name: boxName,
            kind: 'cloud',
            registeredAt: new Date().toISOString(),
          });
          // Persist the relay URL + token to a 0600 file so sibling
          // `agentbox-ctl` invocations that don't inherit this daemon's env
          // (the interactive agent's tmux login shell, the host-driven
          // `agentbox git push`) can still reach the in-box relay. Cloud boxes
          // have no global env to inherit from (unlike docker's `docker run -e`).
          try {
            writeRelayEnvFile(`http://127.0.0.1:${String(boxRelayPort)}`, boxToken);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            process.stderr.write(`agentbox-ctl: failed to write relay env file: ${msg}\n`);
          }
          process.stdout.write(
            `agentbox-ctl: in-sandbox relay (mode=box) listening on :${String(boxRelayPort)}\n`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(`agentbox-ctl: in-sandbox relay failed to start: ${msg}\n`);
        }
      }
    } else {
      const upstreamUrl = transport.upstream;
      try {
        inBoxForwarder = await startBoxRelayForwarder({
          port: boxRelayPort,
          upstream: new URL(upstreamUrl),
          logger: (line) => process.stdout.write(`relay(fwd): ${line}\n`),
        });
        process.stdout.write(
          `agentbox-ctl: in-box relay forwarder listening on :${String(boxRelayPort)} -> ${upstreamUrl}\n`,
        );
        // Control-plane cloud box: no global env (unlike docker's `-e`), so
        // sibling ctl invocations (the tmux login shell's `git lease-token`)
        // need the relay URL+token persisted to the 0600 file — same as the
        // mode:'box' branch. The docker forwarder skips this (it has global env).
        if (process.env.AGENTBOX_BOX_KIND === 'cloud') {
          const boxToken = process.env.AGENTBOX_RELAY_TOKEN ?? '';
          try {
            writeRelayEnvFile(`http://127.0.0.1:${String(boxRelayPort)}`, boxToken);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            process.stderr.write(`agentbox-ctl: failed to write relay env file: ${msg}\n`);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`agentbox-ctl: in-box relay forwarder failed to start: ${msg}\n`);
      }
    }

    // AFTER the forwarder is listening: the watcher's first tick posts an RPC
    // through :8788, and starting it earlier meant a guaranteed ECONNREFUSED
    // on a fresh box, leaving already-granted tools unlinked until the next
    // reconcile a minute later.
    toolLinks.start();

    if (process.env.AGENTBOX_CREDENTIAL_SYNC !== '0') {
      // Start on the BAKED list immediately, then upgrade (below). Never await
      // the fetch: on a cloud box `agents.list` is parked on the in-sandbox
      // relay's HostActionQueue, which has no timeout and only expires entries
      // when the host's poller drains it — so with the host off (a resumed
      // independent box) the await never returns. That cost the box its
      // credential fan-out entirely, and left SIGTERM/SIGINT unregistered so it
      // could not even shut down cleanly. `toolLinks.start()` has this shape too.
      credentialsWatcher = new CredentialsWatcher({ relay: sup.relayClient });
      credentialsWatcher.start();
    }

    // Ask the host which files to watch and which agents to probe, rather than
    // trusting the lists compiled into this binary: ctl is baked into the image,
    // so a box built before an agent existed would otherwise never see it — and
    // a plugin agent, which can never be baked, would be invisible forever. Any
    // failure leaves both consumers on the baked lists they already run on.
    //
    // OUTSIDE the credential-sync gate, even though one of its two consumers is
    // the credential watcher. It used to be inside, so a box created with
    // `--no-credential-sync` never upgraded its agent PROBE list either — a
    // fourth agent's session was then invisible in `agentbox list` on that box,
    // for a reason that had nothing to do with credentials.
    //
    // Fired AFTER the forwarder is listening, like `toolLinks.start()`:
    // `agents.list` is an RPC through :8788, and earlier it is a guaranteed
    // ECONNREFUSED on a fresh box.
    const watcher = credentialsWatcher;
    applyWatch = (watch) => {
      watcher?.setFiles(watch.files);
      reporter.setSessions(watch.sessions);
      agentUnits = watch.units;
      agentRenders = watch.renders;
    };
    let shuttingDown = false;
    // Retried with backoff: a hub-built cloud box launches ctl BEFORE the hub
    // registers it, so the first answer can be "unknown box" (the gateway of a
    // hub-built openclaw box never came up on first boot).
    void fetchWatchListWithRetry({
      stopped: () => shuttingDown,
      onRetry: (source, delay) =>
        process.stderr.write(
          `agentbox-ctl: agents.list ${source === 'timeout' ? 'timed out' : 'unavailable'}; retrying in ${String(Math.round(delay / 1000))}s\n`,
        ),
    }).then(async (watch) => {
      if (watch.source === 'host') {
        watcher?.setFiles(watch.files);
        // Same answer, second consumer: which agents to probe for activity. The
        // reporter is already running on its baked list, so this only ever
        // upgrades it — an agent added after this image was baked starts being
        // probed without a re-bake.
        reporter.setSessions(watch.sessions);
        // Third consumer: the units a `surface: 'service'` agent contributes.
        // Applied through the reload DIFF, never through `init()`, which is what
        // keeps this fetch off the critical path — the box already came up on
        // the workspace yaml, and a host that never answers costs the service
        // agent its unit rather than costing the box its supervisor.
        agentUnits = watch.units;
        agentRenders = watch.renders;
        // Fourth: the hub's skills library, linked into each agent that declares
        // a `dir` injection. Its own pass, never awaited here, and it never
        // throws: a host with no library leaves the box exactly as it was.
        void syncBoxSkills({
          linkDirs: watch.skillDirs,
          log: (m) => void process.stderr.write(`agentbox-ctl: ${m}\n`),
        })
          .then((r) => {
            if (r.library) process.stdout.write(`agentbox-ctl: ${describeSkillsSync(r)}\n`);
          })
          .catch((err: unknown) => {
            // An unhandled rejection would take the whole daemon down.
            process.stderr.write(
              `agentbox-ctl: skills sync failed: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          });
        // The library dir named in each agent's skills manifest (a `manifest`
        // injection). Never throws; a file it cannot parse is logged and left alone.
        void registerSkillsManifests(watch.skillManifests, {
          log: (m) => void process.stderr.write(`agentbox-ctl: ${m}\n`),
        });
        // Fifth: the AgentBox entries in each agent's MCP config. Never throws;
        // a file it cannot parse is logged and left alone.
        void registerBoxMcp(watch.mcpTargets, {
          log: (m) => void process.stderr.write(`agentbox-ctl: ${m}\n`),
        });
        // Sixth: read the box's library MCP servers once, so the hub records the
        // set (`Box.mcpServers`) before any agent starts the `servers` entry.
        void fetchMcpServers()
          .then((set) => {
            if (set.servers.length > 0) {
              const names = set.servers.map((s) => s.name).join(', ');
              process.stdout.write(`agentbox-ctl: mcp servers: ${names}\n`);
            }
          })
          .catch((err: unknown) => {
            process.stderr.write(
              `agentbox-ctl: mcp servers: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          });
        if (watch.units.length === 0 && watch.renders.length === 0) return;
        try {
          const diff = await sup.reload(await buildConfig());
          const applied = [...diff.added, ...diff.changed];
          if (applied.length > 0) {
            process.stdout.write(`agentbox-ctl: agent units applied: ${applied.join(', ')}\n`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(`agentbox-ctl: failed to apply agent units: ${msg}\n`);
        }
        return;
      }
      process.stderr.write(
        `agentbox-ctl: agents.list ${watch.source === 'timeout' ? 'timed out' : 'unavailable'}; keeping the baked watch list\n`,
      );
    });

    // Session history (docs/agent-history-plan.md). After the forwarder for the
    // same reason as `toolLinks.start()`: it talks RPC through :8788.
    const historyLoop =
      process.env.AGENTBOX_HISTORY === '0'
        ? null
        : new HistoryLoop({ log: (line) => process.stderr.write(`agentbox-ctl: ${line}\n`) });
    historyLoop?.start();
    const memoryLoop =
      process.env.AGENTBOX_HISTORY === '0'
        ? null
        : new MemoryLoop({ log: (line) => process.stderr.write(`agentbox-ctl: ${line}\n`) });
    memoryLoop?.start();

    const shutdown = async (signal: string): Promise<void> => {
      shuttingDown = true;
      process.stdout.write(`agentbox-ctl: ${signal} — shutting down\n`);
      historyLoop?.stop();
      memoryLoop?.stop();
      if (codexScraper) codexScraper.stop();
      if (claudeScraper) claudeScraper.stop();
      if (credentialsWatcher) {
        credentialsWatcher.stop();
        // A credential that rotated in this box's last seconds is worth one
        // final awaited attempt — every other copy of that login is dead.
        await credentialsWatcher.flush();
      }
      toolLinks.stop();
      oomGuard?.stop();
      reporter.stop();
      reporter.flush();
      server.close();
      await sup.stopAll();
      if (inBoxRelay) await inBoxRelay.close();
      if (inBoxForwarder) await inBoxForwarder.close();
      process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));
  });
