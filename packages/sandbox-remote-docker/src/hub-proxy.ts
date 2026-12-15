/**
 * Reach a `docker:hub` box through the control box that owns it, when this
 * machine may not dial its engine (see `dial-guard.ts`): exec and single-file
 * transfer over that hub's `/api/v1/boxes/{id}/exec` and `/file`. Everything a
 * PC does to such a box (`cp` both ways, a host-reach copy served here, any
 * scripted exec) is built on these three, so they are the whole surface.
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import type { CloudExecOptions, CloudExecResult, CloudState } from '@agentbox/core';
import { loadEffectiveConfig } from '@agentbox/config';
import { hubBearerFor } from '@agentbox/sandbox-core';

export interface HubBoxProxy {
  exec(cmd: string, opts?: CloudExecOptions): Promise<CloudExecResult>;
  uploadFile(localPath: string, remotePath: string): Promise<void>;
  downloadFile(remotePath: string, localPath: string): Promise<void>;
  state(): Promise<CloudState>;
}

export interface HubBoxProxyOptions {
  controlPlaneUrl: string;
  /** The box's id on that hub. */
  boxId: string;
  /** Bearer for the hub; resolved from this machine's credentials when absent. */
  token?: string;
  fetch?: typeof fetch;
}

async function bearerFor(url: string): Promise<string> {
  const configured = await loadEffectiveConfig(homedir())
    // The machine's own hub, never a per-command `--hub` override.
    .then((c) => c.layers.global.values.relay?.controlPlaneUrl)
    .catch(() => undefined);
  return hubBearerFor(url, 'api', configured ? { configuredUrl: configured } : {});
}

async function failure(res: Response, what: string): Promise<Error> {
  let msg = `${String(res.status)} ${res.statusText}`;
  try {
    const body = (await res.json()) as { error?: { message?: string } | string };
    const m = typeof body.error === 'string' ? body.error : body.error?.message;
    if (m) msg = m;
  } catch {
    /* not JSON */
  }
  return new Error(`remote-docker: ${what} through the control box failed: ${msg}`);
}

/** Map the hub's box `state` onto a backend state. Pure. */
export function cloudStateFromHub(state: string | undefined): CloudState {
  switch (state) {
    case 'running':
      return 'running';
    case 'paused':
      return 'paused';
    case 'stopped':
    case 'exited':
      return 'stopped';
    default:
      return 'missing';
  }
}

/** POST `body` and read the answer, with no header deadline (see `exec`). */
async function postWithoutHeaderTimeout(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<Response> {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? await import('node:https') : await import('node:http');
  return new Promise<Response>((resolve, reject) => {
    const req = mod.request(
      u,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode ?? 500,
              statusText: res.statusMessage ?? '',
            }),
          ),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

export function hubBoxProxy(opts: HubBoxProxyOptions): HubBoxProxy {
  const base = opts.controlPlaneUrl.replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const id = encodeURIComponent(opts.boxId);
  let token: string | undefined = opts.token;
  const headers = async (extra: Record<string, string> = {}): Promise<Record<string, string>> => {
    token ??= await bearerFor(base);
    if (!token) {
      throw new Error(
        `remote-docker: no credential for ${base} on this computer; run \`agentbox hub login ${base}\``,
      );
    }
    return { authorization: `Bearer ${token}`, ...extra };
  };
  return {
    async exec(cmd, execOpts = {}) {
      const body = JSON.stringify({
        cmd,
        ...(execOpts.user ? { user: execOpts.user } : {}),
        ...(execOpts.cwd ? { cwd: execOpts.cwd } : {}),
        ...(execOpts.env ? { env: execOpts.env } : {}),
        ...(execOpts.attemptTimeoutMs ? { timeoutMs: execOpts.attemptTimeoutMs } : {}),
      });
      const h = await headers({ 'content-type': 'application/json' });
      const url = `${base}/api/v1/boxes/${id}/exec`;
      // The hub answers only when the command ends, and the global fetch gives
      // up waiting for headers after 5 minutes: a longer command would be cut
      // off here while it keeps running in the box. A plain request has no such
      // limit; the hub bounds the command itself.
      const res = opts.fetch
        ? await doFetch(url, { method: 'POST', headers: h, body })
        : await postWithoutHeaderTimeout(url, h, body);
      if (!res.ok) throw await failure(res, 'exec');
      const out = (await res.json()) as Partial<CloudExecResult>;
      return {
        exitCode: typeof out.exitCode === 'number' ? out.exitCode : 1,
        stdout: out.stdout ?? '',
        stderr: out.stderr ?? '',
      };
    },
    async uploadFile(localPath, remotePath) {
      const size = (await stat(localPath)).size;
      const res = await doFetch(
        `${base}/api/v1/boxes/${id}/file?path=${encodeURIComponent(remotePath)}`,
        {
          method: 'PUT',
          headers: await headers({
            'content-type': 'application/octet-stream',
            'content-length': String(size),
          }),
          body: Readable.toWeb(createReadStream(localPath)) as unknown as NonNullable<
            RequestInit['body']
          >,
          // Required by undici for a streamed request body.
          duplex: 'half',
        } as RequestInit,
      );
      if (!res.ok) throw await failure(res, `upload to ${remotePath}`);
    },
    async downloadFile(remotePath, localPath) {
      const res = await doFetch(
        `${base}/api/v1/boxes/${id}/file?path=${encodeURIComponent(remotePath)}`,
        { headers: await headers() },
      );
      if (!res.ok || !res.body) throw await failure(res, `download of ${remotePath}`);
      await mkdir(dirname(localPath), { recursive: true });
      await pipeline(
        Readable.fromWeb(res.body as unknown as NodeWebReadableStream<Uint8Array>),
        createWriteStream(localPath),
      );
    },
    async state() {
      const res = await doFetch(`${base}/api/v1/boxes/${id}`, { headers: await headers() });
      if (res.status === 404) return 'missing';
      if (!res.ok) throw await failure(res, 'state');
      const body = (await res.json()) as { state?: string; box?: { state?: string } };
      return cloudStateFromHub(body.state ?? body.box?.state);
    },
  };
}
