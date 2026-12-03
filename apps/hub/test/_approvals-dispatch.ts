// Routes an /api/v1/approvals or /api/v1/activity request to its App-Router
// handler the way Next would, so a test exercises the real route modules
// without a Next runtime.
import * as list from '../app/(approvals)/api/v1/approvals/route';
import * as answer from '../app/(approvals)/api/v1/approvals/[id]/answer/route';
import * as activity from '../app/(approvals)/api/v1/activity/route';

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => unknown;

const STATIC: Record<string, Record<string, unknown>> = {
  '/api/v1/approvals': list,
  '/api/v1/activity': activity,
};

export async function dispatchApprovals(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  let mod = STATIC[path];
  let params: Record<string, string> = {};
  const m = /^\/api\/v1\/approvals\/([^/]+)\/answer$/.exec(path);
  if (!mod && m) {
    mod = answer;
    params = { id: decodeURIComponent(m[1]) };
  }
  const handler = mod?.[req.method] as Handler | undefined;
  if (!handler) return new Response(null, { status: 405 });
  return (await handler(req, { params: Promise.resolve(params) })) as Response;
}
