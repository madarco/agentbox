/**
 * A deployed control box's hub is its container's main process (PID 1 of the
 * `hub deploy` container), and every `agentbox` the hub runs — a box's
 * `checkpoint create` RPC, the create worker, a `docker exec` by the operator —
 * is a child of it with the same env. None of them may stop, restart or replace
 * that hub: the container's restart policy owns its lifecycle, and the only
 * hub the CLI knows how to spawn is the plain `localhost` one, which comes up
 * with a fresh token gate that no enrolled device or API key passes.
 *
 * The guard is applied at the lifecycle functions (`ensureHub`, `stopHub`,
 * `ensureRelay`, `stopRelay`) so no single command has to remember it.
 */
import { isDeployedHubProcess } from './hub-expose.js';
import { isValidRelayPort, relayPort, setRelayPort } from './relay-port.js';

export class DeployedHubLifecycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeployedHubLifecycleError';
  }
}

/** The port the deployed hub binds (`AGENTBOX_HUB_PORT`), or null when unset/invalid. */
export function deployedHubPort(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number | null {
  const port = Number.parseInt(env.AGENTBOX_HUB_PORT ?? '', 10);
  return isValidRelayPort(port) ? port : null;
}

/**
 * Point this process's relay port at the deployed hub's own port, so every
 * `/healthz` probe targets the hub the container runs rather than `relay.port`.
 */
export function adoptDeployedHubPort(
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const port = deployedHubPort(env);
  if (port !== null && port !== relayPort()) setRelayPort(port);
}

/**
 * The deployed hub's `/api/v1` as seen from inside its container: loopback on
 * its own port, authorized by the API key the hub itself was started with (a
 * child inherits it). Null outside a deployed hub process.
 */
export function deployedHubApiTarget(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { url: string; apiKey: string } | null {
  if (!isDeployedHubProcess(env)) return null;
  const port = deployedHubPort(env) ?? relayPort();
  return { url: `http://127.0.0.1:${String(port)}`, apiKey: env.AGENTBOX_HUB_API_KEY ?? '' };
}

/** Throw when `action` would stop or replace the hub of a deployed control box. */
export function refuseOnDeployedHub(
  action: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  if (!isDeployedHubProcess(env)) return;
  throw new DeployedHubLifecycleError(
    `refusing to ${action}: this is a deployed control box, whose hub is the container's own ` +
      'process. Restart it with `agentbox hub update` from your PC, or `docker compose restart` ' +
      'on the server.',
  );
}
