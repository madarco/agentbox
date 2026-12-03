// The system domain's part of the host backend: provider credentials and the
// size advisory, and the remote-docker host aliases (register, probe, forget,
// bake). Built by lib/hub-backend.ts with the two seams it owns: the job queue's
// wake-up and project resolution. Imports stay relative: the custom server's
// esbuild bundle reaches this file through hub-backend.
import { ALL_ORGANIZATIONS, type TenantFilter } from '@agentbox/core';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  loadEffectiveConfig,
  resolveBoxSize,
  setConfigValue,
  unsetConfigValue,
} from '@agentbox/config';
import { enqueuePrepareJob, loadQueue } from '@agentbox/relay';
import { readState, resolveProviderDescriptor } from '@agentbox/sandbox-core';
import type {
  ActionResult,
  CreateBoxResult,
  HubBackend,
  RemoteDockerHostView,
} from '../../../lib/boxes/backend-types';
import type { ProviderSizeCheck } from '../../../lib/boxes/types';
import {
  isRuntimeProviderName,
  loadProviderModuleByName,
} from '../../../lib/provider-importers.js';

export interface SystemBackendDeps {
  /** Wake the hub worker after a job is enqueued. */
  pokeQueue(): void;
  resolveProjectPath(projectId: string, tenant: TenantFilter): Promise<string | null>;
}

/** The registered remote-docker host aliases as create/settings-facing views. */
export async function loadRemoteDockerHostViews(): Promise<RemoteDockerHostView[]> {
  const rd = await import('@agentbox/sandbox-remote-docker');
  const prepared = rd.readPreparedState();
  const cfg = await loadEffectiveConfig(os.homedir());
  const dflt = (cfg.effective.box.remoteDockerHost || '').trim();
  return rd.listHostAliases().map(({ alias, entry }) => {
    const baked = prepared?.hosts[alias];
    return {
      alias,
      // Report the connection when there is one: the ssh string can be an alias
      // from the machine that shared the host, which reads as nonsense here.
      ssh: entry.connection ? describeHostConnection(entry.connection) : entry.ssh,
      baked: Boolean(baked),
      ...(baked ? { bakedImageRef: baked.imageRef } : {}),
      default: alias === dflt,
      ...(entry.connection?.identityFile ? { managedKey: true } : {}),
    };
  });
}

/** How the hub dials a shared host: the `ssh -G` expansion plus our own key. */
export interface HostDialConnection {
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
}

/** `[user@]host[:port]` for a resolved connection. IPv6 keeps its brackets. */
export function describeHostConnection(conn: HostDialConnection): string {
  const host = conn.host.includes(':') ? `[${conn.host}]` : conn.host;
  return `${conn.user ? `${conn.user}@` : ''}${host}${conn.port !== undefined ? `:${String(conn.port)}` : ''}`;
}

export function createSystemBackend(
  deps: SystemBackendDeps,
): Pick<
  HubBackend,
  | 'setProviderCredentials'
  | 'checkProviderSize'
  | 'listRemoteDockerHosts'
  | 'addRemoteDockerHost'
  | 'removeRemoteDockerHost'
  | 'bakeRemoteDockerHost'
> {
  return {
    async setProviderCredentials(id, fields): Promise<ActionResult> {
      try {
        if (!isRuntimeProviderName(id)) return { ok: false, error: `unknown provider ${id}` };
        // Nothing to store for a provider that declares no credential fields
        // (docker; remote-docker connects as you over your own ssh config).
        if (resolveProviderDescriptor(id)?.credentials.fields.length === 0) return { ok: true };
        const mod = await loadProviderModuleByName(id);
        if (!mod.setCredentials) {
          return { ok: false, error: `provider ${id} does not support credential setup` };
        }
        const res = await mod.setCredentials(fields);
        // Never surface secret values; only ok/error.
        return res.ok ? { ok: true } : { ok: false, error: res.error ?? 'invalid credentials' };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async checkProviderSize(id, size, query): Promise<ProviderSizeCheck> {
      const spec = size.trim();
      const where = query?.location?.trim() ?? '';
      if (spec.length === 0 && where.length === 0) return { rebakeRequired: false };
      // Advisory, never fatal: an unknown provider, a plugin that fails to
      // import, or a backend without the hook all mean "nothing to say", and a
      // create form must not be blocked by a question it only asked to be
      // helpful. Mirrors `apps/cli/src/lib/size-advisory.ts`.
      try {
        if (!isRuntimeProviderName(id)) return { rebakeRequired: false };
        const mod = await loadProviderModuleByName(id);
        const reason = spec ? (mod.sizeIgnoredReason?.(spec) ?? null) : null;
        const out: ProviderSizeCheck = reason
          ? { rebakeRequired: true, reason }
          : { rebakeRequired: false };
        if (where && mod.checkPlacement) {
          // An empty size is what the create would use: the project's
          // configured one (global when no project), else the provider's own
          // default, which the hook applies.
          const root = query?.projectId
            ? await deps.resolveProjectPath(query.projectId, query.tenant ?? ALL_ORGANIZATIONS)
            : null;
          const effective =
            spec ||
            (await loadEffectiveConfig(root ?? os.homedir())
              .then((c) => resolveBoxSize(c.effective, id))
              .catch(() => ''));
          const verdict = await mod.checkPlacement({
            size: effective,
            location: where,
            ...(query?.agent && query.agent !== 'none' ? { agents: [query.agent] } : {}),
          });
          if (verdict) {
            out.offered = verdict.offered;
            if (!verdict.offered && verdict.reason) out.offeredReason = verdict.reason;
          }
        }
        return out;
      } catch {
        return { rebakeRequired: false };
      }
    },
    async listRemoteDockerHosts(): Promise<RemoteDockerHostView[]> {
      return loadRemoteDockerHostViews();
    },
    async addRemoteDockerHost(alias, ssh, opts): Promise<ActionResult> {
      try {
        const rd = await import('@agentbox/sandbox-remote-docker');
        const trimmedSsh = ssh.trim();
        if (!rd.isValidAlias(alias)) {
          return {
            ok: false,
            error: `invalid host alias "${alias}" — use a plain name (letters, digits, ., _, -; no @, :, /)`,
          };
        }
        if (!trimmedSsh) return { ok: false, error: 'SSH connection is required' };
        if (rd.getHostAlias(alias)) {
          return { ok: false, error: `host alias "${alias}" already exists` };
        }
        // A shared host arrives with its own key. Write it before probing — the
        // probe has to run as the registered entry will, or a 201 would only
        // prove that whatever ssh picked by default happened to work.
        // Structural, not the package's exported type: the remote-docker package
        // is only ever dynamically imported here, to keep it out of the bundle.
        let connection: HostDialConnection | undefined = opts?.connection
          ? { ...opts.connection }
          : undefined;
        if (opts?.identity) {
          if (!connection) {
            return { ok: false, error: 'identity requires connection (the ssh -G expansion)' };
          }
          const dir = rd.hostKeyDir(alias);
          await mkdir(dir, { recursive: true, mode: 0o700 });
          const keyPath = path.join(dir, 'id_ed25519');
          const body = opts.identity.endsWith('\n') ? opts.identity : `${opts.identity}\n`;
          await writeFile(keyPath, body, { mode: 0o600 });
          // writeFile's mode is umask-masked; ssh refuses a group-readable key.
          await chmod(keyPath, 0o600);
          connection = { ...connection, identityFile: keyPath };
        }
        // Probe before saving so an unreachable host / missing docker is rejected.
        // With a connection, probe THAT — the ssh string may be an alias only the
        // sharing machine can resolve.
        const probeSpec = connection ? describeHostConnection(connection) : trimmedSsh;
        const probe = await rd.probeRemoteEngine(
          probeSpec,
          connection?.identityFile
            ? {
                identity: connection.identityFile,
                knownHosts: path.join(rd.hostKeyDir(alias), 'known_hosts'),
              }
            : undefined,
        );
        if (!probe.ok)
          return { ok: false, error: probe.error ?? `${probeSpec}: remote engine unusable` };
        rd.upsertHostAlias(alias, trimmedSsh, connection);
        if (opts?.default) {
          await setConfigValue('global', 'box.remoteDockerHost', alias, os.homedir(), {
            raw: true,
          });
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async removeRemoteDockerHost(alias) {
      try {
        const rd = await import('@agentbox/sandbox-remote-docker');
        rd.removeHostAlias(alias);
        rd.removePreparedHost(alias);
        // Clear the global default if it pointed at this alias.
        const cfg = await loadEffectiveConfig(os.homedir());
        if (cfg.layers.global.values.box?.remoteDockerHost === alias) {
          await unsetConfigValue('global', 'box.remoteDockerHost', os.homedir());
        }
        // Boxes whose sandbox id was baked against this alias are now unreachable.
        const { boxes } = await readState();
        const boxesAffected = boxes
          .filter(
            (b) =>
              b.provider === 'remote-docker' &&
              typeof b.cloud?.sandboxId === 'string' &&
              b.cloud.sandboxId.startsWith(`${alias}/`),
          )
          .map((b) => b.name);
        return { ok: true, boxesAffected };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async bakeRemoteDockerHost(alias): Promise<CreateBoxResult> {
      try {
        const rd = await import('@agentbox/sandbox-remote-docker');
        if (!rd.getHostAlias(alias)) return { ok: false, error: `no such host alias ${alias}` };
        // The `docker:<alias>` spec bakes THIS host (the worker parses it out).
        const spec = `docker:${alias}`;
        // Reuse an in-flight bake for the same host if present.
        const existing = (await loadQueue()).find(
          (j) =>
            j.kind === 'prepare' &&
            j.providerName === spec &&
            (j.status === 'queued' || j.status === 'running'),
        );
        if (existing) return { ok: true, jobId: existing.id };
        const { job } = await enqueuePrepareJob({ providerName: spec });
        deps.pokeQueue();
        return { ok: true, jobId: job.id };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
