// /api/v1/custody/<scope>/<...> — the path-addressed custody verbs, the client
// surface for `agentbox hub credentials/secrets/custody/project` and the tray/web.
//
//   PUT     store bytes at a custody path          → metadata only ({changed,sha256,size,…})
//   DELETE  remove one custody entry               → 204 / 404
//   GET     read a stored blob's BYTES             → ELEVATED (see below)
//
// METADATA-ONLY CONTRACT. Custody holds agent credentials, `.env` files and per-box
// SSH PRIVATE KEYS. The `/api/v1` gate is the hub API key (proxy.ts), which on a
// control box travels to the tray / web / thin clients — so a byte-echoing route
// keyed on it alone would be a credential-disclosure bug. list/PUT/DELETE therefore
// return metadata only and are API-key-gated; the byte-read GET requires a SECOND,
// non-distributed credential:
//   - password profile (a real/exposed control box): the admin token
//     (`AGENTBOX_RELAY_ADMIN_TOKEN`), presented as `X-Agentbox-Admin-Token`. A
//     caller with only the hub API key is refused (401) — that refusal IS the
//     contract. The PC that ran `hub setup`/`expose` holds the admin token, so its
//     `credentials pull` / SSH-key adopt still round-trips.
//   - token profile (a plain local hub): the hub token already gated the request in
//     proxy.ts, and it is a machine-local secret (not distributed like the API key),
//     so it is itself the elevated credential — BUT only over loopback. The localhost
//     hub binds 0.0.0.0 (Step 2), so this route is LAN-reachable; a non-loopback
//     byte-read is refused even with a valid token (server.ts stamps the loopback
//     verdict onto PEER_LOOPBACK_HEADER; peer-gated like /admin/*, adminGateAllows).
//
// Reaches the store through globalThis (set by server.ts) so @agentbox/relay stays
// out of Next's bundle (a runtime import of FsCustodyStore ERR_MODULE_NOT_FOUNDs on
// execa in the standalone build — see global.d.ts).
import { authMode } from '@/lib/auth-config';
import { custodyByteReadAuthorized } from '@/lib/custody-auth';
import { PEER_LOOPBACK_HEADER } from '@/lib/peer';
import { fail, ok } from '@/lib/envelope';
import { readJson } from '@/lib/json-body';
import { slotCustody } from '@agentbox/core';
import { normalizeCustodyPathSegments as normalizeCustodyPath } from '@/app/(system)/lib/custody-path';
import { custodyAccessProblem, custodySlotOf } from '@/app/(system)/lib/custody-slots';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Whether this request may read a stored blob's bytes. The proxy has already gated
 * the API key/hub token; this layers the elevated admin-token check on top for byte
 * reads only. The decision is a pure, unit-tested helper (see custody-auth.ts) so
 * the fail-closed invariant survives a refactor of this route.
 */
function byteReadAllowed(req: Request): boolean {
  const provided = req.headers.get('x-agentbox-admin-token') ?? '';
  return custodyByteReadAuthorized({
    providedTokenIsDevice:
      provided.length > 0 && Boolean(globalThis.__AGENTBOX_HUB_DEVICES?.verifyToken(provided)),
    mode: authMode(),
    adminToken: process.env.AGENTBOX_RELAY_ADMIN_TOKEN ?? '',
    providedToken: provided,
    // server.ts stamps this from the real socket peer after stripping any
    // client-supplied copy, so a remote caller can't forge a loopback verdict.
    isLoopback: req.headers.get(PEER_LOOPBACK_HEADER) === '1',
  });
}

type HubCustody = NonNullable<typeof globalThis.__AGENTBOX_HUB_CUSTODY>;

/**
 * The store as this caller sees it: `agents/<agent>/...` is the caller's own
 * slot on a hub with users (`custody-slots.ts`). Refuses a path the caller may
 * not touch.
 */
async function custodyFor(
  req: Request,
  path: string,
  write: boolean,
): Promise<HubCustody | Response> {
  const custody = globalThis.__AGENTBOX_HUB_CUSTODY;
  if (!custody) return fail('backend_unavailable', 'custody is not enabled on this hub');
  const slot = await custodySlotOf(req);
  const refused = custodyAccessProblem(req, path, slot, write);
  if (refused) return fail('forbidden', refused);
  return slotCustody(custody, slot);
}

export async function GET(
  req: Request,
  ctx: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const norm = normalizeCustodyPath((await ctx.params).path);
  if (!norm.ok) return fail('invalid_request', norm.message);
  if (!byteReadAllowed(req)) {
    return fail(
      'unauthorized',
      authMode() === 'password'
        ? 'reading a custody value requires the admin token (send X-Agentbox-Admin-Token); the hub API key can list and write but never read a stored value'
        : 'reading a custody value is loopback-only on a local hub (custody holds credentials and SSH private keys); read it from the hub machine itself, not over the network',
    );
  }
  const custody = await custodyFor(req, norm.path, false);
  if (custody instanceof Response) return custody;
  try {
    const found = await custody.get(norm.path);
    if (!found) return fail('not_found', 'no such custody entry');
    return ok({ ...found.entry, data: found.data.toString('base64') });
  } catch (err) {
    return fail('internal', err instanceof Error ? err.message : 'custody get failed');
  }
}

export async function PUT(
  req: Request,
  ctx: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const norm = normalizeCustodyPath((await ctx.params).path);
  if (!norm.ok) return fail('invalid_request', norm.message);
  const custody = await custodyFor(req, norm.path, true);
  if (custody instanceof Response) return custody;

  const body = await readJson(req);
  if (!body.ok) return fail('invalid_request', body.message);
  const data = (body.value as { data?: unknown }).data;
  if (typeof data !== 'string') return fail('invalid_request', 'expected { data: <base64> }');
  const buf = Buffer.from(data, 'base64');
  // base64 decoding is lenient (it drops junk rather than throwing), so round-trip
  // it: a value that doesn't re-encode identically was not base64 and would be
  // stored silently truncated.
  if (buf.toString('base64') !== data.replace(/\s+/g, '')) {
    return fail('invalid_request', 'data is not valid base64');
  }
  try {
    const result = await custody.put(norm.path, buf);
    // Metadata only — never the stored bytes.
    return ok(result);
  } catch (err) {
    return fail('internal', err instanceof Error ? err.message : 'custody put failed');
  }
}

export async function DELETE(
  req: Request,
  ctx: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const norm = normalizeCustodyPath((await ctx.params).path);
  if (!norm.ok) return fail('invalid_request', norm.message);
  const custody = await custodyFor(req, norm.path, true);
  if (custody instanceof Response) return custody;
  try {
    const hit = await custody.delete(norm.path);
    if (!hit) return fail('not_found', 'no such custody entry');
    return new Response(null, { status: 204 });
  } catch (err) {
    return fail('internal', err instanceof Error ? err.message : 'custody delete failed');
  }
}
