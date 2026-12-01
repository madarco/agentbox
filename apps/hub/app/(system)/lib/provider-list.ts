// Every provider a box can be created on, and whether this host is set up for it.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadEffectiveConfig } from '@agentbox/config';
import type { QueueJob } from '@agentbox/relay';
import {
  controlPlaneDeployPath,
  listProviderDescriptors,
  readPreparedStateRaw,
  resolveProviderDescriptor,
  secretsEnvPath,
} from '@agentbox/sandbox-core';
import type { ProviderOption } from '../../../lib/boxes/types';
import { fetchRemoteProviders, resolveRemoteHub } from '../../../lib/remote-hub';
import { mergeRemoteProviders, withoutLocalDocker } from './provider-origin';
import { loadRemoteDockerHostViews } from './system-backend';

const execFileAsync = promisify(execFile);

// remote-docker keeps no single base image — it's a set of SSH host aliases in
// `~/.agentbox/remote-docker-hosts.json`, each baked (or lazily built) on its own.
// A direct sync read (mirrors readPreparedStateRaw/readSecretsKeys) keeps the hot
// `listProviders` path off the remote-docker package's dynamic import.
function remoteDockerHostCount(): number {
  try {
    const raw = JSON.parse(
      readFileSync(path.join(os.homedir(), '.agentbox', 'remote-docker-hosts.json'), 'utf8'),
    ) as { hosts?: Record<string, unknown> };
    return raw.hosts && typeof raw.hosts === 'object' ? Object.keys(raw.hosts).length : 0;
  } catch {
    return 0;
  }
}

/**
 * Which providers a box can be created on right now. docker is always available
 * (its base self-heals); a cloud provider is usable only once its base is baked —
 * `~/.agentbox/<provider>-prepared.json` with a `base`. That marker read is sync +
 * offline (no cloud SDK), so it's cheap to compute on every getData(). A prepared
 * marker implies a prior `<provider> login`, so it's a sufficient readiness proxy.
 */
export function isProviderConfigured(id: string): boolean {
  // remote-docker is usable as soon as one host alias is registered (the image
  // builds lazily on first create); it never writes a top-level `base` marker.
  if (id === 'remote-docker') return remoteDockerHostCount() > 0;
  // A provider whose base self-heals on create (docker) — or a plugin that owns
  // its own setup story and declares no bake — is ready as soon as it exists.
  // Demanding a `base` marker of those would report every one of them as broken.
  if (!resolveProviderDescriptor(id)?.bake.required) return true;
  const raw = readPreparedStateRaw(id);
  return !!(raw && typeof raw === 'object' && (raw as { base?: unknown }).base);
}

/** Set of KEY names present in `~/.agentbox/secrets.env` (values ignored). */
export function readSecretsKeys(): Set<string> {
  const out = new Set<string>();
  let body = '';
  try {
    body = readFileSync(secretsEnvPath(), 'utf8');
  } catch {
    return out;
  }
  for (const line of body.split(/\r?\n/)) {
    const stripped = line.startsWith('export ') ? line.slice('export '.length) : line;
    const eq = stripped.indexOf('=');
    if (eq > 0) out.add(stripped.slice(0, eq).trim());
  }
  return out;
}

/**
 * Whether a provider has credentials configured (secrets.env or the shell env).
 *
 * The key NAMES come from the provider's descriptor; the values are never read,
 * so this stays cheap and SDK-free. A provider that declares no keys needs no
 * credentials (docker, remote-docker) and is therefore always satisfied — which
 * is also the right answer for a plugin that hasn't declared any, since a `false`
 * there would disable its bake button for a credential it never wanted.
 */
export function hasProviderCredentials(id: string, keys: Set<string>): boolean {
  const envKeys = resolveProviderDescriptor(id)?.credentials.envKeys ?? [];
  if (envKeys.length === 0) return true;
  return envKeys.some((k) => keys.has(k) || !!process.env[k]);
}

/** Whether an executable is on PATH (used to precheck hetzner's ssh/scp). */
export async function binOnPath(name: string): Promise<boolean> {
  try {
    await execFileAsync(process.platform === 'win32' ? 'where' : 'which', [name], {
      timeout: 4000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Every provider a box can be created on — built-ins AND registered plugins.
 *
 * Iterating descriptors rather than `PROVIDER_NAMES` is what makes a community
 * provider visible: the create path has always accepted plugin names, but a
 * provider absent from this list never reaches a picker in the web UI or tray.
 */
export function listProviders(jobs: QueueJob[]): ProviderOption[] {
  const keys = readSecretsKeys();
  return listProviderDescriptors().map((d) => {
    const id = d.name;
    // Keep "Docker (local)" but drop the "(cloud …)" qualifier from cloud labels
    // — the picker just wants the provider name.
    const label = id === 'docker' ? d.label : d.label.replace(/\s*\(.*\)$/, '');
    const configured = isProviderConfigured(id);
    const hasCredentials = hasProviderCredentials(id, keys);
    // An in-flight bake for this provider (queued or running) — lets the UI show
    // a live progress stream and disable a second bake.
    const bake = jobs.find(
      (j) =>
        j.kind === 'prepare' &&
        j.providerName === id &&
        (j.status === 'queued' || j.status === 'running'),
    );
    let reason: string | undefined;
    if (!configured) {
      reason =
        id === 'remote-docker'
          ? 'Add a host in Settings to run boxes on your own machine over SSH.'
          : hasCredentials
            ? 'Credentials set — bake the base image to finish setup.'
            : 'Not set up — add credentials, then bake the base image.';
    }
    return {
      id,
      label,
      configured,
      hasCredentials,
      jobId: bake?.id,
      reason,
      // The declarative half of the descriptor, straight through to the client.
      // It comes from a sync snapshot (the config table, or plugins.json for a
      // plugin), so serving it costs nothing and needs no opt-in flag — clients
      // use it to render credential forms, pace progress bars, and gate
      // capability-specific UI without hardcoding provider names.
      kind: d.kind,
      credentials: d.credentials,
      bake: d.bake,
      capabilities: d.capabilities,
      ...(d.sizes ? { sizes: d.sizes } : {}),
      ...(d.sizeHint ? { sizeHint: d.sizeHint } : {}),
      ...(d.sizeAppliesAt ? { sizeAppliesAt: d.sizeAppliesAt } : {}),
      ...(d.regions ? { regions: d.regions } : {}),
      ...(d.regionHint ? { regionHint: d.regionHint } : {}),
    };
  });
}

/**
 * Swap in the CONTROL BOX's cloud rows when one is configured. The rule itself
 * is pure and lives in `boxes/provider-origin`; this is the IO half.
 */
export async function withRemoteProviders(local: ProviderOption[]): Promise<ProviderOption[]> {
  const arranged = (await localDockerHidden()) ? withoutLocalDocker(local) : local;
  const remote = await fetchRemoteProviders();
  if (remote === undefined) return arranged; // no control box — everything is local
  const target = await resolveRemoteHub();
  return mergeRemoteProviders({ local: arranged, remote, hubUrl: target?.url });
}

/**
 * Whether plain docker is off on this hub — the same rule the CLI applies to
 * `create` and its provider lists (`dockerProvidersHidden`), plus the case the
 * CLI never sees: a hub with no docker engine at all, which is every deployed
 * control box (the hub runs in a container; its engine is the `hub` host).
 * A control box that is THIS machine (`hub expose`) keeps docker: its engine is
 * this engine.
 */
async function localDockerHidden(): Promise<boolean> {
  if (!(await binOnPath('docker'))) return true;
  try {
    const { effective } = await loadEffectiveConfig(os.homedir());
    if (effective.hub.mode === 'local') return false;
    if (effective.hub.mode === 'thin') return true;
    if (!effective.relay.controlPlaneUrl) return false;
    return !(await controlBoxIsThisMachine());
  } catch {
    return false;
  }
}

async function controlBoxIsThisMachine(): Promise<boolean> {
  try {
    const raw = readFileSync(controlPlaneDeployPath(), 'utf8');
    return (JSON.parse(raw) as { provider?: string }).provider === 'local';
  } catch {
    return false;
  }
}

/**
 * For the create pickers only: replace the single `remote-docker` provider entry
 * with one `docker:<alias>` option per registered host, so a user can create a box
 * on a specific machine. Keeps the single entry (guiding to Settings) when there
 * are no hosts. Settings never asks for this — it renders one Remote Docker row and
 * nests the hosts itself.
 */
export async function expandRemoteDockerHosts(base: ProviderOption[]): Promise<ProviderOption[]> {
  const idx = base.findIndex((p) => p.id === 'remote-docker');
  if (idx < 0) return base;
  const hosts = await loadRemoteDockerHostViews();
  if (hosts.length === 0) return base;
  const perHost: ProviderOption[] = hosts.map((h) => ({
    // id stays the `docker:<alias>` create spec; the label reads like "Docker (local)".
    id: `docker:${h.alias}`,
    label: `Docker (${h.alias})`,
    configured: true,
    hasCredentials: true,
    reason: h.baked
      ? undefined
      : 'Image builds on first create — bake it in Settings for a faster start.',
  }));
  return [...base.slice(0, idx), ...perHost, ...base.slice(idx + 1)];
}
