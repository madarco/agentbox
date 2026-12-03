import { execInBox } from './docker.js';

export interface DockerdLaunchResult {
  up: boolean;
  reason?: string;
}

/**
 * Shared image-cache volume across boxes. When a box is created with
 * `dockerCacheShared=true`, its in-box dockerd's data root is this volume
 * instead of the per-box `agentbox-docker-<id>` volume. Mutually exclusive at
 * runtime: only one box can hold the lock on `/var/lib/docker` at a time —
 * dockerd's own boltdb lock will refuse a second start. This is a power-user
 * feature for users who run boxes serially and want pulled layers to persist
 * across recreations; documented as such on the CLI flag.
 */
export const SHARED_DOCKER_CACHE_VOLUME = 'agentbox-docker-cache';

export function dockerVolumeName(boxId: string, shared: boolean): string {
  return shared ? SHARED_DOCKER_CACHE_VOLUME : `agentbox-docker-${boxId}`;
}

/** dockerd's runtime state a restore leaves stale, under both `/run` spellings. */
export const STALE_DOCKER_RUNTIME_DIRS = [
  '/run/docker/containerd',
  '/run/docker/runtime-runc',
  '/var/run/docker/containerd',
  '/var/run/docker/runtime-runc',
] as const;

/**
 * Shell that clears the in-box dockerd's stale runtime state (managed
 * containerd task dirs + runc container state) when no dockerd, containerd or
 * shim of it is alive. Restored from a checkpoint, or after a hard stop of a
 * docker box, those trees name containers whose processes are gone, and dockerd
 * then cannot start them (`mkdir .../moby/<id>: file exists`, then `container
 * with given ID already exists`). `agentbox-dockerd-start` does the same wipe
 * itself; this host-side copy exists for boxes, checkpoints and bases that
 * still carry an older script. Never touches /var/lib/docker. `[r]` keeps the
 * pgrep pattern from matching the `bash -c` that runs this very snippet.
 *
 * `sudo` is prefixed to the rm (e.g. `$SUDO` or `''` when already root).
 */
export function staleDockerRuntimeWipeScript(sudo = ''): string {
  const prefix = sudo ? `${sudo} ` : '';
  return [
    `if command -v pgrep >/dev/null 2>&1 && ! pgrep -x dockerd >/dev/null 2>&1 \\`,
    `  && ! pgrep -f '[r]un/docker/containerd/containerd\\.(sock|toml)' >/dev/null 2>&1; then`,
    `  ${prefix}rm -rf ${STALE_DOCKER_RUNTIME_DIRS.join(' ')} \\`,
    `    || echo 'agentbox: could not clear the stale dockerd runtime state (continuing)'`,
    `fi`,
  ].join('\n');
}

/**
 * Spawn the in-container dockerd via `/usr/local/bin/agentbox-dockerd-start`
 * detached, then poll for `/var/run/docker.sock` to become accept()-able.
 * Best-effort, mirroring {@link launchVncDaemon} — failure is logged but
 * doesn't fail box creation. Default timeout 30s: first start has to
 * initialize iptables + the storage graphdriver, which is slower than the
 * VNC stack.
 */
export async function launchDockerdDaemon(
  container: string,
  timeoutMs = 30_000,
): Promise<DockerdLaunchResult> {
  // The wipe rides the same detached exec, ahead of the script: a box built from
  // an older image ships a dockerd-start without it (the wipe never fails the
  // launch). One exec, so a create/start pays no extra round trip.
  const result = await execInBox(
    container,
    ['bash', '-c', `${staleDockerRuntimeWipeScript()}\nexec /usr/local/bin/agentbox-dockerd-start`],
    { user: 'root', detach: true },
  );
  if (result.exitCode !== 0) {
    return { up: false, reason: `docker exec failed: ${result.stderr || result.stdout}` };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = await execInBox(
      container,
      [
        'bash',
        '-lc',
        '[ -S /var/run/docker.sock ] && docker -H unix:///var/run/docker.sock info >/dev/null 2>&1',
      ],
      { user: 'root' },
    );
    if (probe.exitCode === 0) return { up: true };
    await new Promise((r) => setTimeout(r, 200));
  }
  return { up: false, reason: `dockerd did not become ready within ${String(timeoutMs)}ms` };
}
