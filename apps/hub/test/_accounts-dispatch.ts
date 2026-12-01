// Routes a /api/v1/accounts request to its App-Router handler the way Next would,
// so a test exercises the real route modules without a Next runtime.
import * as list from '../app/(subscriptions)/api/v1/accounts/route';
import * as importRoute from '../app/(subscriptions)/api/v1/accounts/import/route';
import * as defaults from '../app/(subscriptions)/api/v1/accounts/default/route';
import * as policy from '../app/(subscriptions)/api/v1/accounts/policy/route';
import * as one from '../app/(subscriptions)/api/v1/accounts/[agent]/[id]/route';
import * as login from '../app/(subscriptions)/api/v1/accounts/[agent]/[id]/login/route';
import * as loginCode from '../app/(subscriptions)/api/v1/accounts/[agent]/[id]/login/code/route';
import * as renew from '../app/(subscriptions)/api/v1/accounts/[agent]/[id]/renew/route';

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => unknown;

const STATIC: Record<string, Record<string, unknown>> = {
  '/api/v1/accounts': list,
  '/api/v1/accounts/import': importRoute,
  '/api/v1/accounts/default': defaults,
  '/api/v1/accounts/policy': policy,
};

const TAILS: Record<string, Record<string, unknown>> = {
  '': one,
  '/login': login,
  '/login/code': loginCode,
  '/renew': renew,
};

export async function dispatchAccounts(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  let mod = STATIC[path];
  let params: Record<string, string> = {};
  const m = /^\/api\/v1\/accounts\/([^/]+)\/([^/]+)(\/login\/code|\/login|\/renew)?$/.exec(path);
  if (!mod && m) {
    mod = TAILS[m[3] ?? ''];
    params = { agent: decodeURIComponent(m[1]!), id: decodeURIComponent(m[2]!) };
  }
  const handler = mod?.[req.method] as Handler | undefined;
  if (!handler) return new Response(null, { status: 405 });
  return (await handler(req, { params: Promise.resolve(params) })) as Response;
}
