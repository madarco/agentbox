// Routes a /api/v1/history or /api/v1/usage request to its App-Router handler
// the way Next would, so a test exercises the real route modules without a
// Next runtime.
import * as chunks from '../app/(dashboard)/api/v1/history/chunks/route';
import * as host from '../app/(dashboard)/api/v1/history/host/route';
import * as memory from '../app/(dashboard)/api/v1/history/memory/route';
import * as memoryFile from '../app/(dashboard)/api/v1/history/memory/file/route';
import * as memoryRepos from '../app/(dashboard)/api/v1/history/memory/repos/route';
import * as memoryVersions from '../app/(dashboard)/api/v1/history/memory/versions/route';
import * as search from '../app/(dashboard)/api/v1/history/search/route';
import * as sessions from '../app/(dashboard)/api/v1/history/sessions/route';
import * as session from '../app/(dashboard)/api/v1/history/sessions/[ref]/route';
import * as sessionRaw from '../app/(dashboard)/api/v1/history/sessions/[ref]/raw/route';
import * as sessionTurns from '../app/(dashboard)/api/v1/history/sessions/[ref]/turns/route';
import * as usage from '../app/(dashboard)/api/v1/usage/route';
import * as contributions from '../app/(dashboard)/api/v1/usage/contributions/route';
import * as contributionsSync from '../app/(dashboard)/api/v1/usage/contributions/sync/route';
import * as share from '../app/(dashboard)/api/v1/usage/share/route';
import * as shareOne from '../app/(dashboard)/api/v1/usage/share/[id]/route';
import * as stats from '../app/(dashboard)/api/v1/usage/stats/route';

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => unknown;

const STATIC: Record<string, Record<string, unknown>> = {
  '/api/v1/history/chunks': chunks,
  '/api/v1/history/host': host,
  '/api/v1/history/memory': memory,
  '/api/v1/history/memory/file': memoryFile,
  '/api/v1/history/memory/repos': memoryRepos,
  '/api/v1/history/memory/versions': memoryVersions,
  '/api/v1/history/search': search,
  '/api/v1/history/sessions': sessions,
  '/api/v1/usage': usage,
  '/api/v1/usage/contributions': contributions,
  '/api/v1/usage/contributions/sync': contributionsSync,
  '/api/v1/usage/share': share,
  '/api/v1/usage/stats': stats,
};

export async function dispatchHistory(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  let mod = STATIC[path];
  let params: Record<string, string> = {};
  const s = /^\/api\/v1\/history\/sessions\/([^/]+)(\/raw|\/turns)?$/.exec(path);
  const sh = /^\/api\/v1\/usage\/share\/([^/]+)$/.exec(path);
  if (!mod && s) {
    mod = s[2] === '/raw' ? sessionRaw : s[2] === '/turns' ? sessionTurns : session;
    params = { ref: decodeURIComponent(s[1]!) };
  } else if (!mod && sh) {
    mod = shareOne;
    params = { id: decodeURIComponent(sh[1]!) };
  }
  const handler = mod?.[req.method] as Handler | undefined;
  if (!handler) return new Response(null, { status: 405 });
  return (await handler(req, { params: Promise.resolve(params) })) as Response;
}
