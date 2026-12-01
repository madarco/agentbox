// GET /api/v1/history/sessions/{ref}/raw?path= — one transcript file of the
// session, streamed and byte-identical to what the edge shipped (redactions keep
// the length). Default: the session's main file; `path` picks a subagent file by
// the agent-relative path the detail route lists. Headers name the file.
// A byte stream, so a plain route handler outside the contract; it resolves the
// session the way the contract's procedures do.
import { ORPCError } from '@orpc/server';
import { toApiError } from '@agentbox/hub-api';
import { fail } from '@/app/(dashboard)/api/v1/lib/envelope';
import { resolveSessionRef } from '@/app/(history)/lib/procedures';
import { requireOrg } from '@/lib/request-scope';

/** The caller's `{ organizationId, teamId }`, as the gate stamped it. */
function scopeOf(req: Request) {
  const { organizationId, teamId } = requireOrg(req);
  return { organizationId, teamId };
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  req: Request,
  ctx: { params: Promise<{ ref: string }> },
): Promise<Response> {
  const history = globalThis.__AGENTBOX_HUB_HISTORY;
  if (!history) return fail('backend_unavailable', 'session history is not enabled on this hub');
  const tenant = scopeOf(req);
  let key: string;
  try {
    key = await resolveSessionRef(history, (await ctx.params).ref, tenant);
  } catch (e) {
    if (!(e instanceof ORPCError)) throw e;
    const { status, body } = toApiError(e);
    return Response.json(body, { status });
  }
  const path = new URL(req.url).searchParams.get('path') ?? undefined;
  const file = await history.sessionFile(key, path || undefined, tenant);
  if (!file)
    return fail('not_found', path ? `the session has no file ${path}` : 'the session has no files');
  // One fixed length for the header and the body: the file may still grow.
  const iter = history.rawStream(file.id, file.offset);
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iter.next();
        if (next.done) controller.close();
        else controller.enqueue(new Uint8Array(next.value));
      } catch (e) {
        controller.error(e);
      }
    },
    async cancel() {
      await iter.return(undefined);
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/x-ndjson',
      'content-length': String(file.offset),
      'x-agentbox-history-path': file.path,
    },
  });
}
