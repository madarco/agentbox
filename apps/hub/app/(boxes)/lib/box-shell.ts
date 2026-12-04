// A `docker:hub` box driven for a computer that cannot dial its engine: the
// engine is this hub's own, reachable only from here (and from the computer that
// deployed it), so a PC's `cp` and any exec it needs go through these three.
// remote-docker only: every other provider is reached by the computer directly.
import type { CloudBackend, CloudHandle } from '@agentbox/core';
import type { HubBackend } from '../../../lib/boxes/backend-types';
import type { ActionResult, BoxExecResult } from './backend-types';
import { ensureBoxRunning, errMsg, resolveBoxProvider, type BoxBackendDeps } from './box-access';

const PROVIDER = 'remote-docker';

async function resolve(
  id: string,
  hydrate: BoxBackendDeps['hydrate'],
): Promise<{ backend: CloudBackend; handle: CloudHandle } | { error: string }> {
  const rp = await resolveBoxProvider(id, hydrate);
  if (!rp) return { error: `box ${id} not found` };
  if ((rp.box.provider ?? 'docker') !== PROVIDER || !rp.box.cloud?.sandboxId) {
    return {
      error: `box ${rp.box.name} is not a remote-docker box of this hub; reach it from your computer directly`,
    };
  }
  await ensureBoxRunning(rp.provider, rp.box);
  const { remoteDockerBackend } = await import('@agentbox/sandbox-remote-docker');
  return { backend: remoteDockerBackend, handle: { sandboxId: rp.box.cloud.sandboxId } };
}

export function createBoxShellBackend({
  hydrate,
}: BoxBackendDeps): Pick<HubBackend, 'execInBox' | 'putBoxFile' | 'getBoxFile'> {
  return {
    async execInBox(id, input): Promise<BoxExecResult> {
      try {
        const r = await resolve(id, hydrate);
        if ('error' in r) return { ok: false, error: r.error };
        const res = await r.backend.exec(r.handle, input.cmd, {
          ...(input.user ? { user: input.user } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.env ? { env: input.env } : {}),
          ...(input.timeoutMs ? { attemptTimeoutMs: input.timeoutMs } : {}),
        });
        return { ok: true, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async putBoxFile(id, remotePath, localPath): Promise<ActionResult> {
      try {
        const r = await resolve(id, hydrate);
        if ('error' in r) return { ok: false, error: r.error };
        await r.backend.uploadFile(r.handle, localPath, remotePath);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async getBoxFile(id, remotePath, localPath): Promise<ActionResult> {
      try {
        const r = await resolve(id, hydrate);
        if ('error' in r) return { ok: false, error: r.error };
        await r.backend.downloadFile(r.handle, remotePath, localPath);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  };
}
