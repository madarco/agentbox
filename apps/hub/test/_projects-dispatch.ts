// Routes a /api/v1/{projects,checkouts,checkpoints} request to its App-Router
// handler the way Next would, so a test exercises the real route modules
// without a Next runtime.
import * as projects from '../app/(projects)/api/v1/projects/route';
import * as project from '../app/(projects)/api/v1/projects/[id]/route';
import * as bots from '../app/(projects)/api/v1/projects/[id]/bots/route';
import * as branches from '../app/(projects)/api/v1/projects/[id]/branches/route';
import * as preflight from '../app/(projects)/api/v1/projects/[id]/create-preflight/route';
import * as restore from '../app/(projects)/api/v1/projects/[id]/restore/route';
import * as seed from '../app/(projects)/api/v1/projects/[id]/seed/route';
import * as repos from '../app/(projects)/api/v1/projects/[id]/repos/route';
import * as config from '../app/(projects)/api/v1/projects/[id]/config/route';
import * as multiRepo from '../app/(projects)/api/v1/projects/multi-repo/route';
import * as repoProject from '../app/(projects)/api/v1/projects/repo/route';
import * as checkouts from '../app/(projects)/api/v1/checkouts/route';
import * as checkpoints from '../app/(projects)/api/v1/checkpoints/route';
import * as checkpointDefault from '../app/(projects)/api/v1/checkpoints/default/route';

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => unknown;

const STATIC: Record<string, Record<string, unknown>> = {
  '/api/v1/projects': projects,
  '/api/v1/projects/multi-repo': multiRepo,
  '/api/v1/projects/repo': repoProject,
  '/api/v1/checkouts': checkouts,
  '/api/v1/checkpoints': checkpoints,
  '/api/v1/checkpoints/default': checkpointDefault,
};

const PER_PROJECT: Record<string, Record<string, unknown>> = {
  '': project,
  '/bots': bots,
  '/branches': branches,
  '/create-preflight': preflight,
  '/restore': restore,
  '/seed': seed,
  '/repos': repos,
  '/config': config,
};

export async function dispatchProjects(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  let mod = STATIC[path];
  let params: Record<string, string> = {};
  const m = /^\/api\/v1\/projects\/([^/]+)(\/[a-z-]+)?$/.exec(path);
  if (!mod && m) {
    mod = PER_PROJECT[m[2] ?? ''];
    params = { id: decodeURIComponent(m[1]) };
  }
  const handler = mod?.[req.method] as Handler | undefined;
  if (!handler) return new Response(null, { status: 405 });
  return (await handler(req, { params: Promise.resolve(params) })) as Response;
}
