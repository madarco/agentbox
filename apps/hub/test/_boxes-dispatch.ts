// Routes a request for the boxes domain (/boxes, /jobs) to its App-Router
// handler the way Next would, so a test exercises the real route modules
// without a Next runtime.
import * as boxes from '../app/(boxes)/api/v1/boxes/route';
import * as box from '../app/(boxes)/api/v1/boxes/[id]/route';
import * as action from '../app/(boxes)/api/v1/boxes/[id]/[action]/route';
import * as account from '../app/(boxes)/api/v1/boxes/[id]/account/route';
import * as agent from '../app/(boxes)/api/v1/boxes/[id]/agent/route';
import * as assign from '../app/(boxes)/api/v1/boxes/[id]/assign/route';
import * as attach from '../app/(boxes)/api/v1/boxes/[id]/attach/route';
import * as backup from '../app/(boxes)/api/v1/boxes/[id]/backup/route';
import * as branches from '../app/(boxes)/api/v1/boxes/[id]/branches/route';
import * as checkpoint from '../app/(boxes)/api/v1/boxes/[id]/checkpoint/route';
import * as clone from '../app/(boxes)/api/v1/boxes/[id]/clone/route';
import * as exec from '../app/(boxes)/api/v1/boxes/[id]/exec/route';
import * as git from '../app/(boxes)/api/v1/boxes/[id]/git/route';
import * as gitOp from '../app/(boxes)/api/v1/boxes/[id]/git/[op]/route';
import * as logs from '../app/(boxes)/api/v1/boxes/[id]/logs/route';
import * as open from '../app/(boxes)/api/v1/boxes/[id]/open/route';
import * as perf from '../app/(boxes)/api/v1/boxes/[id]/perf/route';
import * as rename from '../app/(boxes)/api/v1/boxes/[id]/rename/route';
import * as services from '../app/(boxes)/api/v1/boxes/[id]/services/route';
import * as servicesRestart from '../app/(boxes)/api/v1/boxes/[id]/services/restart/route';
import * as skills from '../app/(boxes)/api/v1/boxes/[id]/skills/route';
import * as skillsSync from '../app/(boxes)/api/v1/boxes/[id]/skills/sync/route';
import * as stream from '../app/(boxes)/api/v1/boxes/[id]/stream/route';
import * as upload from '../app/(boxes)/api/v1/boxes/[id]/upload/route';
import * as vnc from '../app/(boxes)/api/v1/boxes/[id]/vnc/route';
import * as web from '../app/(boxes)/api/v1/boxes/[id]/web/route';
import * as jobs from '../app/(boxes)/api/v1/jobs/route';
import * as job from '../app/(boxes)/api/v1/jobs/[id]/route';
import * as jobLogs from '../app/(boxes)/api/v1/jobs/[id]/logs/route';
import * as loginCode from '../app/(boxes)/api/v1/jobs/[id]/login-code/route';

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => unknown;

const ID = '([^/]+)';
const sub = (name: string) => new RegExp(`^/boxes/${ID}/${name}$`);

// In Next's precedence: a static segment beats a dynamic one at the same depth.
const ROUTES: [RegExp, Record<string, unknown>, string[]][] = [
  [/^\/boxes$/, boxes, []],
  [new RegExp(`^/boxes/${ID}$`), box, ['id']],
  [sub('account'), account, ['id']],
  [sub('agent'), agent, ['id']],
  [sub('assign'), assign, ['id']],
  [sub('attach'), attach, ['id']],
  [sub('backup'), backup, ['id']],
  [sub('branches'), branches, ['id']],
  [sub('checkpoint'), checkpoint, ['id']],
  [sub('clone'), clone, ['id']],
  [sub('exec'), exec, ['id']],
  [sub('git'), git, ['id']],
  [new RegExp(`^/boxes/${ID}/git/([^/]+)$`), gitOp, ['id', 'op']],
  [sub('logs'), logs, ['id']],
  [sub('open'), open, ['id']],
  [sub('perf'), perf, ['id']],
  [sub('rename'), rename, ['id']],
  [sub('services'), services, ['id']],
  [sub('services/restart'), servicesRestart, ['id']],
  [sub('skills'), skills, ['id']],
  [sub('skills/sync'), skillsSync, ['id']],
  [sub('stream'), stream, ['id']],
  [sub('upload'), upload, ['id']],
  [sub('vnc'), vnc, ['id']],
  [sub('web'), web, ['id']],
  [new RegExp(`^/boxes/${ID}/([^/]+)$`), action, ['id', 'action']],
  [/^\/jobs$/, jobs, []],
  [new RegExp(`^/jobs/${ID}$`), job, ['id']],
  [new RegExp(`^/jobs/${ID}/logs$`), jobLogs, ['id']],
  [new RegExp(`^/jobs/${ID}/login-code$`), loginCode, ['id']],
];

export async function dispatchBoxes(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname.replace(/^\/api\/v1/, '');
  for (const [re, mod, names] of ROUTES) {
    const m = re.exec(path);
    if (!m) continue;
    const params = Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1]!)]));
    const handler = mod[req.method] as Handler | undefined;
    if (!handler) return new Response(null, { status: 405 });
    return (await handler(req, { params: Promise.resolve(params) })) as Response;
  }
  return new Response(null, { status: 404 });
}
