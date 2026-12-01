// Routes a skills-domain /api/v1 request (/skills, /skill-machines,
// /skill-skips, /skill-bindings, /skill-status) to its App-Router handler the
// way Next would, so a test exercises the real route modules without a Next runtime.
import * as skills from '../app/(dashboard)/api/v1/skills/route';
import * as skill from '../app/(dashboard)/api/v1/skills/[name]/route';
import * as approve from '../app/(dashboard)/api/v1/skills/[name]/approve/route';
import * as diff from '../app/(dashboard)/api/v1/skills/[name]/diff/route';
import * as propose from '../app/(dashboard)/api/v1/skills/[name]/propose/route';
import * as refresh from '../app/(dashboard)/api/v1/skills/[name]/refresh/route';
import * as skillMd from '../app/(dashboard)/api/v1/skills/[name]/skill-md/route';
import * as tarball from '../app/(dashboard)/api/v1/skills/[name]/tarball/route';
import * as bindings from '../app/(dashboard)/api/v1/skill-bindings/route';
import * as resolve from '../app/(dashboard)/api/v1/skill-bindings/resolve/route';
import * as machines from '../app/(dashboard)/api/v1/skill-machines/route';
import * as compare from '../app/(dashboard)/api/v1/skill-machines/[id]/compare/route';
import * as pull from '../app/(dashboard)/api/v1/skill-machines/[id]/pull/route';
import * as send from '../app/(dashboard)/api/v1/skill-machines/[id]/send/route';
import * as skips from '../app/(dashboard)/api/v1/skill-skips/route';
import * as skip from '../app/(dashboard)/api/v1/skill-skips/[name]/route';
import * as status from '../app/(dashboard)/api/v1/skill-status/route';

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => unknown;

const STATIC: Record<string, Record<string, unknown>> = {
  '/api/v1/skills': skills,
  '/api/v1/skill-bindings': bindings,
  '/api/v1/skill-bindings/resolve': resolve,
  '/api/v1/skill-machines': machines,
  '/api/v1/skill-skips': skips,
  '/api/v1/skill-status': status,
};

const SKILL_SUB: Record<string, Record<string, unknown>> = {
  '': skill,
  '/approve': approve,
  '/diff': diff,
  '/propose': propose,
  '/refresh': refresh,
  '/skill-md': skillMd,
  '/tarball': tarball,
};

const MACHINE_SUB: Record<string, Record<string, unknown>> = {
  '/compare': compare,
  '/pull': pull,
  '/send': send,
};

export async function dispatchSkills(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  let mod = STATIC[path];
  let params: Record<string, string> = {};
  let m: RegExpExecArray | null;
  if (!mod && (m = /^\/api\/v1\/skills\/([^/]+)(\/[a-z-]+)?$/.exec(path))) {
    mod = SKILL_SUB[m[2] ?? ''];
    params = { name: decodeURIComponent(m[1]!) };
  } else if (!mod && (m = /^\/api\/v1\/skill-machines\/([^/]+)(\/[a-z]+)$/.exec(path))) {
    mod = MACHINE_SUB[m[2]!];
    params = { id: decodeURIComponent(m[1]!) };
  } else if (!mod && (m = /^\/api\/v1\/skill-skips\/([^/]+)$/.exec(path))) {
    mod = skip;
    params = { name: decodeURIComponent(m[1]!) };
  }
  const handler = mod?.[req.method] as Handler | undefined;
  if (!handler) return new Response(null, { status: 405 });
  return (await handler(req, { params: Promise.resolve(params) })) as Response;
}
