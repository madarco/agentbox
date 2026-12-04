/**
 * Which engine a `docker:hub` box may be dialed on from THIS machine.
 *
 * A sandbox id bakes a host ALIAS (`hub/agentbox-<name>`), and every machine
 * resolves an alias from its own registry. `hub` is special: it names "the
 * control box's own engine", and a control box writes it for itself while each
 * deploying computer writes it for the control box IT deployed. So a PC that
 * deployed control box X, signed in to control box Y and adopted one of Y's
 * `docker:hub` boxes would dial X's engine for it: `No such container` at best,
 * a same-named container of someone else at worst.
 *
 * The rule, fail closed: a `hub`-alias box that a control box owns is dialed
 * here only when this machine's `hub` alias is the one the deploy wrote
 * (`agentbox-hub`) AND the deploy record names the box's own control box. Any
 * other case goes through that control box's API (`via-hub`), never through an
 * engine this machine happens to call `hub`.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { BoxRecord } from '@agentbox/core';
import {
  AGENTBOX_HUB_SSH_ALIAS,
  controlPlaneDeployPath,
  readState,
  type ControlPlaneDeployRecord,
} from '@agentbox/sandbox-core';
import type { SshTargetArgs } from '@agentbox/sandbox-core';
import { getHostAlias } from './hosts-registry.js';
import { hubBoxProxy, type HubBoxProxy } from './hub-proxy.js';
import { ensureTunnel, HUB_ENGINE_ALIAS } from './remote-docker.js';
import { parseSandboxId, type RemoteTarget } from './target.js';

/** The control box a deploy record names, as host names its URL may use. */
function deployHosts(deploy: Pick<ControlPlaneDeployRecord, 'url' | 'domain' | 'ip'>): string[] {
  const out: string[] = [];
  if (deploy.url) {
    try {
      out.push(new URL(deploy.url).hostname.toLowerCase());
    } catch {
      /* not a URL: ignored */
    }
  }
  if (deploy.domain) out.push(deploy.domain.toLowerCase());
  if (deploy.ip) out.push(deploy.ip.toLowerCase());
  return out;
}

/** Whether `controlPlaneUrl` is the control box `deploy` describes. Pure. */
export function sameControlBox(
  controlPlaneUrl: string,
  deploy: Pick<ControlPlaneDeployRecord, 'url' | 'domain' | 'ip'> | null | undefined,
): boolean {
  if (!deploy) return false;
  let host: string;
  try {
    host = new URL(controlPlaneUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return deployHosts(deploy).includes(host);
}

export type HubEngineDial =
  | { kind: 'dial' }
  /** Reach the box through the control box at `controlPlaneUrl`; `why` is for messages. */
  | { kind: 'via-hub'; controlPlaneUrl: string; why: string };

/** {@link resolveHubEngineDial}'s decision, from what it read. Pure. */
export function hubEngineDialDecision(input: {
  /** The alias the sandbox id bakes. */
  alias: string;
  /** This process is a control box's hub (it owns its `hub` engine). */
  isControlBox: boolean;
  /** This machine's record of the box, when it has one. */
  box?: Pick<BoxRecord, 'cloud'>;
  /** This machine's own `hub` alias, when registered. */
  localHubAlias?: { ssh: string };
  /** This machine's control-box deploy record, when it deployed one. */
  deploy?: Pick<ControlPlaneDeployRecord, 'url' | 'domain' | 'ip' | 'provider'> | null;
}): HubEngineDial {
  if (input.alias !== HUB_ENGINE_ALIAS || input.isControlBox) return { kind: 'dial' };
  const cloud = input.box?.cloud;
  // No record (a create in flight), or a box this machine built on its own
  // engine (no control box, or a control box that only relays for it): ours.
  if (!cloud?.controlPlaneUrl || cloud.hostSeeded === true) return { kind: 'dial' };
  const url = cloud.controlPlaneUrl;
  if (!input.localHubAlias) {
    return { kind: 'via-hub', controlPlaneUrl: url, why: 'no `hub` engine is registered here' };
  }
  if (input.localHubAlias.ssh !== AGENTBOX_HUB_SSH_ALIAS) {
    return {
      kind: 'via-hub',
      controlPlaneUrl: url,
      why: `the \`hub\` engine here points at ${input.localHubAlias.ssh}, not a control box this computer deployed`,
    };
  }
  if (input.deploy?.provider === 'local' || !sameControlBox(url, input.deploy)) {
    return {
      kind: 'via-hub',
      controlPlaneUrl: url,
      why: 'the `hub` engine here belongs to a different control box than this box',
    };
  }
  return { kind: 'dial' };
}

function readDeployRecordSync(): ControlPlaneDeployRecord | null {
  try {
    const path = controlPlaneDeployPath();
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as ControlPlaneDeployRecord;
  } catch {
    return null;
  }
}

/** The box record this machine holds for `sandboxId`, if any. */
export async function boxForSandboxId(sandboxId: string): Promise<BoxRecord | undefined> {
  const state = await readState().catch(() => null);
  return state?.boxes.find(
    (b) => b.provider === 'remote-docker' && b.cloud?.sandboxId === sandboxId,
  );
}

/** Decide, for this machine, how to reach the box behind `sandboxId`. */
export async function resolveHubEngineDial(
  sandboxId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HubEngineDial & { box?: BoxRecord }> {
  const alias = parseSandboxId(sandboxId).target.spec;
  // Only `hub` is ambiguous across machines; skip the state read otherwise.
  if (alias !== HUB_ENGINE_ALIAS || env.AGENTBOX_HUB_WORKER === 'on') return { kind: 'dial' };
  const box = await boxForSandboxId(sandboxId);
  const localHubAlias = getHostAlias(HUB_ENGINE_ALIAS);
  const decision = hubEngineDialDecision({
    alias,
    // The control box's own hub sets this; it is the one machine whose `hub`
    // is, by construction, the engine its boxes run on.
    isControlBox: env.AGENTBOX_HUB_WORKER === 'on',
    ...(box ? { box } : {}),
    ...(localHubAlias ? { localHubAlias } : {}),
    deploy: readDeployRecordSync(),
  });
  return { ...decision, ...(box ? { box } : {}) };
}

/** Thrown where an op cannot go through the control box (attach, ports, lifecycle). */
export class HubEngineUnreachableError extends Error {
  constructor(
    readonly controlPlaneUrl: string,
    why: string,
  ) {
    super(
      `remote-docker: this box runs on the docker engine of the control box ${controlPlaneUrl}, and ${why}, ` +
        'so this computer does not dial it. Copies (`agentbox cp`) go through the control box; ' +
        'for a terminal use the hub web UI, or run the command on the computer that deployed that control box.',
    );
    this.name = 'HubEngineUnreachableError';
  }
}

/**
 * The ControlMaster for a box's engine, after the guard: every box-scoped dial
 * (exec, transfer, attach, ssh, port forwards) goes through here, so none of
 * them can reach an engine this machine merely calls `hub`.
 */
export async function ensureBoxTunnel(sandboxId: string): Promise<{
  target: SshTargetArgs;
  remote: RemoteTarget;
  container: string;
}> {
  const decision = await resolveHubEngineDial(sandboxId);
  if (decision.kind === 'via-hub') {
    throw new HubEngineUnreachableError(decision.controlPlaneUrl, decision.why);
  }
  const { target: remote, container } = parseSandboxId(sandboxId);
  const target = await ensureTunnel(sandboxId, remote);
  return { target, remote, container };
}

/** The control box route for `sandboxId`, or null when this machine dials it itself. */
export async function hubProxyFor(sandboxId: string): Promise<HubBoxProxy | null> {
  const decision = await resolveHubEngineDial(sandboxId);
  if (decision.kind !== 'via-hub' || !decision.box) return null;
  return hubBoxProxy({ controlPlaneUrl: decision.controlPlaneUrl, boxId: decision.box.id });
}
