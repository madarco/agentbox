// Routes a /api/v1/devices request to its App-Router handler the way Next would,
// so a test exercises the real route modules without a Next runtime.
import * as list from '../app/(devices)/api/v1/devices/route';
import * as approve from '../app/(devices)/api/v1/devices/approve/route';
import * as code from '../app/(devices)/api/v1/devices/code/route';
import * as deny from '../app/(devices)/api/v1/devices/deny/route';
import * as pending from '../app/(devices)/api/v1/devices/pending/route';
import * as token from '../app/(devices)/api/v1/devices/token/route';
import * as one from '../app/(devices)/api/v1/devices/[id]/route';
import * as revoke from '../app/(devices)/api/v1/devices/[id]/revoke/route';
import * as confirmOwner from '../app/(devices)/api/v1/devices/[id]/confirm-owner/route';

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => unknown;

const STATIC: Record<string, Record<string, unknown>> = {
  '/api/v1/devices': list,
  '/api/v1/devices/approve': approve,
  '/api/v1/devices/code': code,
  '/api/v1/devices/deny': deny,
  '/api/v1/devices/pending': pending,
  '/api/v1/devices/token': token,
};

export async function dispatchDevices(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  let mod = STATIC[path];
  let params: Record<string, string> = {};
  const m = /^\/api\/v1\/devices\/([^/]+)(\/revoke|\/confirm-owner)?$/.exec(path);
  if (!mod && m) {
    mod = m[2] === '/revoke' ? revoke : m[2] ? confirmOwner : one;
    params = { id: decodeURIComponent(m[1]) };
  }
  const handler = mod?.[req.method] as Handler | undefined;
  if (!handler) return new Response(null, { status: 405 });
  return (await handler(req, { params: Promise.resolve(params) })) as Response;
}
