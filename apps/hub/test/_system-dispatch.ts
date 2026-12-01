// Routes a request for the system domain (/system, /health, /agents,
// /open-targets, /prune, /providers, /hosts, /custody, /settings/git-*) to its
// App-Router handler the way Next would, so a test exercises the real route
// modules without a Next runtime.
import * as system from '../app/(dashboard)/api/v1/system/route';
import * as health from '../app/(dashboard)/api/v1/health/route';
import * as agents from '../app/(dashboard)/api/v1/agents/route';
import * as openTargets from '../app/(dashboard)/api/v1/open-targets/route';
import * as prune from '../app/(dashboard)/api/v1/prune/route';
import * as providers from '../app/(dashboard)/api/v1/providers/route';
import * as providerCredentials from '../app/(dashboard)/api/v1/providers/[id]/credentials/route';
import * as providerSizeCheck from '../app/(dashboard)/api/v1/providers/[id]/size-check/route';
import * as providerPrepare from '../app/(dashboard)/api/v1/providers/[id]/prepare/route';
import * as hosts from '../app/(dashboard)/api/v1/hosts/route';
import * as host from '../app/(dashboard)/api/v1/hosts/[alias]/route';
import * as hostBake from '../app/(dashboard)/api/v1/hosts/[alias]/bake/route';
import * as custody from '../app/(dashboard)/api/v1/custody/route';
import * as gitIdentity from '../app/(dashboard)/api/v1/settings/git-identity/route';
import * as gitAccess from '../app/(dashboard)/api/v1/settings/git-access/route';
import * as gitAccounts from '../app/(dashboard)/api/v1/settings/git-accounts/route';
import * as gitAccountCheck from '../app/(dashboard)/api/v1/settings/git-accounts/check/route';
import * as gitAccountLogin from '../app/(dashboard)/api/v1/settings/git-accounts/login/route';
import * as gitAccountLoginSession from '../app/(dashboard)/api/v1/settings/git-accounts/login/[session]/route';
import * as gitAccount from '../app/(dashboard)/api/v1/settings/git-accounts/[host]/[login]/route';

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => unknown;

// In Next's precedence: a static segment beats a dynamic one at the same depth.
const ROUTES: [RegExp, Record<string, unknown>, string[]][] = [
  [/^\/system$/, system, []],
  [/^\/health$/, health, []],
  [/^\/agents$/, agents, []],
  [/^\/open-targets$/, openTargets, []],
  [/^\/prune$/, prune, []],
  [/^\/providers$/, providers, []],
  [/^\/providers\/([^/]+)\/credentials$/, providerCredentials, ['id']],
  [/^\/providers\/([^/]+)\/size-check$/, providerSizeCheck, ['id']],
  [/^\/providers\/([^/]+)\/prepare$/, providerPrepare, ['id']],
  [/^\/hosts$/, hosts, []],
  [/^\/hosts\/([^/]+)$/, host, ['alias']],
  [/^\/hosts\/([^/]+)\/bake$/, hostBake, ['alias']],
  [/^\/custody$/, custody, []],
  [/^\/settings\/git-identity$/, gitIdentity, []],
  [/^\/settings\/git-access$/, gitAccess, []],
  [/^\/settings\/git-accounts$/, gitAccounts, []],
  [/^\/settings\/git-accounts\/check$/, gitAccountCheck, []],
  [/^\/settings\/git-accounts\/login$/, gitAccountLogin, []],
  [/^\/settings\/git-accounts\/login\/([^/]+)$/, gitAccountLoginSession, ['session']],
  [/^\/settings\/git-accounts\/([^/]+)\/([^/]+)$/, gitAccount, ['host', 'login']],
];

export async function dispatchSystem(req: Request): Promise<Response> {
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
