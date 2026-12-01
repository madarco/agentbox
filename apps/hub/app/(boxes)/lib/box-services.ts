// A box's agentbox.yaml services: status, restart and logs.
import type { BoxRecord, Provider } from '@agentbox/core';
import type { BoxStatus as CtlBoxStatus, StatusReply } from '@agentbox/ctl';
import { isValidBoxStatus } from '@agentbox/relay';
import {
  boxLogsArgv,
  boxRestartService,
  boxRestartServices,
  boxServicesStatusRaw,
} from '@agentbox/sandbox-core';
import type {
  BoxLogAttachSpec,
  BoxOpResult,
  HubBackend,
  ServicesResult,
} from '../../../lib/boxes/backend-types';
import { errMsg, resolveBoxProvider, type BoxBackendDeps } from './box-access';

/** Pull the live `agentbox-ctl status --json` snapshot, or null when unreachable. */
async function liveServices(provider: Provider, box: BoxRecord): Promise<StatusReply | null> {
  const r = await boxServicesStatusRaw(provider, box).catch(() => null);
  if (!r || r.exitCode !== 0) return null;
  try {
    return JSON.parse(r.stdout) as StatusReply;
  } catch {
    return null;
  }
}

function mapLiveServices(live: StatusReply): ServicesResult {
  return {
    source: 'live',
    services: live.services.map((s) => ({
      name: s.name,
      state: s.state,
      pid: s.pid,
      restarts: s.restarts,
      lastExitCode: s.lastExitCode,
      blockedOn: s.blockedOn,
      command: s.command,
      probed: s.probed,
    })),
    tasks: live.tasks.map((t) => ({ name: t.name, state: t.state })),
    ports: live.ports.map((p) => ({ port: p.port, service: p.service })),
  };
}

// The persisted snapshot lacks pid/restarts/lastExitCode/command (the compact
// BoxStatusServiceEntry shape); fill with nulls/defaults.
function mapPersistedServices(s: CtlBoxStatus): ServicesResult {
  return {
    source: 'persisted',
    services: s.services.map((sv) => ({
      name: sv.name,
      state: sv.state,
      pid: null,
      restarts: 0,
      lastExitCode: null,
      blockedOn: [],
      command: '',
      probed: sv.probed,
    })),
    tasks: s.tasks.map((t) => ({ name: t.name, state: t.state })),
    ports: s.ports.map((p) => ({ port: p.port, service: p.service })),
  };
}

/** The in-box ctl daemon log (mirrors the CLI's logs.ts DAEMON_LOG_PATH). */
const DAEMON_LOG_PATH = '/var/log/agentbox/ctl-daemon.log';

export function createBoxServicesBackend({
  handle,
  hydrate,
}: BoxBackendDeps): Pick<
  HubBackend,
  'getServices' | 'restartService' | 'boxLogSnapshot' | 'boxLogAttach'
> {
  return {
    async getServices(id): Promise<ServicesResult> {
      const rp = await resolveBoxProvider(id, hydrate).catch(() => null);
      if (!rp)
        return {
          source: 'unavailable',
          services: [],
          tasks: [],
          ports: [],
          error: `box ${id} not found`,
        };
      const live = await liveServices(rp.provider, rp.box);
      if (live) return mapLiveServices(live);
      const snap = handle.statusStore.get(id);
      if (snap && isValidBoxStatus(snap))
        return mapPersistedServices(snap as unknown as CtlBoxStatus);
      return { source: 'unavailable', services: [], tasks: [], ports: [] };
    },
    async restartService(id, name): Promise<BoxOpResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        if (name) {
          const r = await boxRestartService(rp.provider, rp.box, name);
          return r.exitCode === 0
            ? { ok: true, stdout: r.stdout, stderr: r.stderr }
            : {
                ok: false,
                error: (r.stderr || `restart ${name} exited ${String(r.exitCode)}`).trim(),
              };
        }
        // Restart all: read the live service list, then restart each in sequence.
        const live = await liveServices(rp.provider, rp.box);
        if (!live)
          return { ok: false, error: 'could not reach the box supervisor (is the box running?)' };
        const names = live.services.map((s) => s.name);
        if (names.length === 0) return { ok: true };
        const results = await boxRestartServices(rp.provider, rp.box, names);
        const failed = results.filter((r) => r.result.exitCode !== 0).map((r) => r.name);
        return failed.length > 0
          ? { ok: false, error: `failed to restart: ${failed.join(', ')}` }
          : { ok: true };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    async boxLogSnapshot(id, opts): Promise<BoxOpResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        const argv = opts.daemon
          ? ['tail', '-n', String(opts.tail), DAEMON_LOG_PATH]
          : boxLogsArgv(opts.service ?? '', { tail: opts.tail, follow: false });
        const r = await rp.provider.exec(rp.box, argv, { user: 'vscode' });
        return r.exitCode === 0
          ? { ok: true, stdout: r.stdout, stderr: r.stderr }
          : {
              ok: false,
              error: (r.stderr || r.stdout || `logs exited ${String(r.exitCode)}`).trim(),
              exitCode: r.exitCode,
            };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async boxLogAttach(id, opts): Promise<BoxLogAttachSpec> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        const { box, provider } = rp;
        // Split on the same signal logs.ts used inline: docker follows via a raw
        // `docker exec`; every other provider builds an attach argv (SSH/SDK).
        if ((box.provider ?? 'docker') === 'docker') {
          if (!box.container) return { ok: false, error: `box ${box.name} has no container` };
          const inner = opts.daemon
            ? ['tail', '-n', String(opts.tail), '-F', DAEMON_LOG_PATH]
            : boxLogsArgv(opts.service ?? '', { tail: opts.tail, follow: true });
          return {
            ok: true,
            argv: ['docker', 'exec', '--user', 'vscode', box.container, ...inner],
          };
        }
        if (!provider.buildAttach) {
          return { ok: false, error: `provider '${provider.name}' does not support log streaming` };
        }
        const spec = opts.daemon
          ? // `logs`, not `shell`: a non-TTY stream. Vercel runs it on the SDK
            // helper instead of `sbx exec -i`, and SSH backends skip the PTY hop.
            await provider.buildAttach(box, 'logs', {
              user: 'vscode',
              command: `tail -n ${opts.tail} -F ${DAEMON_LOG_PATH}`,
            })
          : await provider.buildAttach(box, 'logs', {
              service: opts.service ?? '',
              tail: opts.tail,
              follow: true,
              user: 'vscode',
            });
        if (spec.argv.length === 0) {
          return { ok: false, error: 'provider.buildAttach returned an empty argv' };
        }
        return { ok: true, argv: spec.argv, env: spec.env, cleanup: spec.cleanup };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  };
}
