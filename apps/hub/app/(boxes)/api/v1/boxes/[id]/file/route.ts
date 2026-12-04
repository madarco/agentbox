// /api/v1/boxes/:id/file?path=<absolute path in the box> — one file in or out
// of a remote-docker box this hub owns, for a computer that cannot dial the
// box's engine (`agentbox cp` to a `docker:hub` box from a PC that did not
// deploy this control box). Raw bytes both ways (`application/octet-stream`):
// a copy runs to `box.cpMaxBytes`, which base64 in JSON would multiply.
//
//   PUT  body -> written to `path` in the box (parents created)
//   GET  the file at `path`
//
// Owner only, like attach.
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { loadEffectiveConfig } from '@agentbox/config';
import { boxPathParam, boxShellGate } from '@/app/(boxes)/lib/box-shell-route';
import { fail, failFromAction, ok } from '@/lib/envelope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** `box.cpMaxBytes` on this hub (100 MiB by default), as for every other copy. */
async function maxBytes(): Promise<number> {
  const cfg = await loadEffectiveConfig(os.homedir()).catch(() => null);
  return cfg?.effective.box.cpMaxBytes ?? 100 * 1024 * 1024;
}

async function scratch(): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentbox-box-file-'));
  return { dir, file: path.join(dir, 'data') };
}

export async function PUT(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await ctx.params;
  const gate = await boxShellGate(req, id);
  if (gate instanceof Response) return gate;
  const target = boxPathParam(req);
  if (target instanceof Response) return target;
  if (!req.body) return fail('invalid_request', 'expected a request body');
  const MAX_BYTES = await maxBytes();
  const tmp = await scratch();
  try {
    let seen = 0;
    const cap = new Transform({
      transform(chunk: Buffer, _enc, done) {
        seen += chunk.length;
        if (seen > MAX_BYTES) done(new Error('too large'));
        else done(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(req.body as unknown as NodeWebReadableStream<Uint8Array>),
        cap,
        createWriteStream(tmp.file),
      );
    } catch (err) {
      if (seen > MAX_BYTES) {
        return fail(
          'invalid_request',
          `a file larger than ${String(MAX_BYTES)} bytes (box.cpMaxBytes on the hub)`,
        );
      }
      throw err;
    }
    const res = await gate.backend.putBoxFile(id, target, tmp.file);
    if (!res.ok) return failFromAction(res.error);
    return ok({ path: target, size: seen });
  } catch (err) {
    return fail('internal', err instanceof Error ? err.message : 'upload failed');
  } finally {
    await rm(tmp.dir, { recursive: true, force: true });
  }
}

export async function GET(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await ctx.params;
  const gate = await boxShellGate(req, id);
  if (gate instanceof Response) return gate;
  const target = boxPathParam(req);
  if (target instanceof Response) return target;
  const tmp = await scratch();
  try {
    const res = await gate.backend.getBoxFile(id, target, tmp.file);
    if (!res.ok) {
      await rm(tmp.dir, { recursive: true, force: true });
      return failFromAction(res.error);
    }
    const size = (await stat(tmp.file)).size;
    const stream = createReadStream(tmp.file);
    stream.on('close', () => {
      void rm(tmp.dir, { recursive: true, force: true });
    });
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(size) },
    });
  } catch (err) {
    await rm(tmp.dir, { recursive: true, force: true });
    return fail('internal', err instanceof Error ? err.message : 'download failed');
  }
}
