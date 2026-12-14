// Which role each request needs, decided once in proxy.ts for every route the
// gate covers: `/api/v1`, `/api/rpc`, `/api/events`, `/api/jobs`, `/api/mcp`, and
// the pages (which have no writes of their own).
//
// The rule is the method: a read (GET, HEAD, OPTIONS) needs a member, a write
// an admin. ACCESS_EXCEPTIONS lists every route that differs, with why.
// `test/access-policy.test.ts` checks that every route.ts is decided and that
// each exception still matches a route, and records the whole table in
// `test/fixtures/access-policy.txt` so a new route shows up in review.
import { contractRoutes, hubApiContract } from '@agentbox/hub-api';
import { isRoleHigherOrEqual, MEMBERS_CREATE_BOXES, type MemberRole } from './permissions';

export type AccessLevel = 'public' | MemberRole;

export interface AccessRule {
  /** Upper-case methods, or `*` for all. */
  methods: readonly string[] | '*';
  /** `/api/v1/boxes/:id/vnc`; `:name*` matches the rest of the path (one segment or more). */
  path: string;
  level: MemberRole;
  why: string;
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const ACCESS_EXCEPTIONS: readonly AccessRule[] = [
  // Everyone enrolls their own computers; the procedures decide whose device a
  // rename or revoke may touch (an owner's any, a member's their own).
  {
    methods: ['POST'],
    path: '/api/v1/devices/approve',
    level: 'member',
    why: 'a member enrolls their own computer; it acts with their role',
  },
  { methods: ['POST'], path: '/api/v1/devices/deny', level: 'member', why: 'device enrollment' },
  {
    methods: ['PATCH'],
    path: '/api/v1/devices/:id',
    level: 'member',
    why: 'renaming your own device (the procedure checks whose it is)',
  },
  {
    methods: ['POST'],
    path: '/api/v1/devices/:id/revoke',
    level: 'member',
    why: 'revoking your own device (the procedure checks whose it is)',
  },
  // Owner only: every device.
  {
    methods: ['DELETE'],
    path: '/api/v1/devices/pending',
    level: 'owner',
    why: "denies every waiting code, anyone's",
  },
  {
    methods: ['POST'],
    path: '/api/v1/devices/:id/confirm-owner',
    level: 'owner',
    why: 'confirms whose device an upgrade assigned',
  },

  // A person's own library skills: the skills library checks whose the skill is
  // (a member writes only their own; a team skill stays an admin's).
  {
    methods: ['PUT', 'DELETE'],
    path: '/api/v1/skills/:name',
    level: 'member',
    why: "uploading or discarding your own skill (the library refuses another person's or a team skill)",
  },
  {
    methods: ['PUT'],
    path: '/api/v1/skills/:name/skill-md',
    level: 'member',
    why: "editing your own skill (the library refuses another person's or a team skill)",
  },
  {
    methods: ['POST', 'DELETE'],
    path: '/api/v1/skills/:name/team',
    level: 'member',
    why: 'an owner asks for their skill to join the team library; only an admin moves it',
  },

  // Custody: each person keeps their own agent logins (`agents/...` is their
  // slot), so a member writes them. The routes decide the rest per path: another
  // person's slot is refused to everyone, and project secrets, bake records,
  // skills and the shared named accounts need an admin. Reading bytes also
  // needs the admin token or a device token (custody-auth.ts).
  {
    methods: ['PUT', 'DELETE'],
    path: '/api/v1/custody/:path*',
    level: 'member',
    why: "a member pushes their own agent logins; the route checks the path's scope",
  },
  // Reads a member may not make: secrets, credentials, and control of a box.
  // Subscriptions belong to a person: each person adds, signs in, renews and
  // removes their own accounts and picks their own default; the procedures
  // allow the account's owner or an admin (account-owners.ts). The on-limit
  // policy stays an admin's.
  {
    methods: ['POST'],
    path: '/api/v1/accounts',
    level: 'member',
    why: 'adding your own setup token or API key (an admin may add one for another member)',
  },
  {
    methods: ['POST'],
    path: '/api/v1/accounts/import',
    level: 'member',
    why: "a computer pushing its owner's own logins; they become that person's accounts",
  },
  {
    methods: ['PUT'],
    path: '/api/v1/accounts/default',
    level: 'member',
    why: 'choosing the account your own new boxes use',
  },
  {
    methods: ['DELETE'],
    path: '/api/v1/accounts/:agent/:id',
    level: 'member',
    why: "removing your own account (the procedure refuses another person's)",
  },
  {
    methods: ['POST'],
    path: '/api/v1/accounts/:agent/:id/renew',
    level: 'member',
    why: "renewing your own login (the procedure refuses another person's)",
  },
  {
    methods: ['GET', 'POST', 'DELETE'],
    path: '/api/v1/accounts/:agent/:id/login',
    level: 'member',
    why: "signing your own account in (the procedure refuses another person's)",
  },
  {
    methods: ['POST'],
    path: '/api/v1/accounts/:agent/:id/login/code',
    level: 'member',
    why: "finishing your own sign-in (the procedure refuses another person's)",
  },
  {
    methods: ['GET'],
    path: '/api/v1/settings/git-accounts/login/:session',
    level: 'admin',
    why: 'a GitHub sign-in in progress (its device code)',
  },
  {
    methods: ['GET'],
    path: '/api/v1/folders',
    level: 'admin',
    why: "the folder names on the hub's own machine",
  },
  {
    methods: ['GET'],
    path: '/api/v1/projects/:id/config',
    level: 'admin',
    why: "a project's agentbox.yaml can carry environment values",
  },
  // Members work on every box of their organization; attaching is the owner's
  // (lib/authz.ts). A box runs on its owner's subscription and git identity,
  // so members create boxes too.
  ...(['/api/v1/boxes', '/api/v1/boxes/:id/clone', '/api/v1/projects/:id/restore'] as const).map(
    (path): AccessRule => ({
      methods: ['POST'],
      path,
      level: MEMBERS_CREATE_BOXES ? 'member' : 'admin',
      why: 'creating a box (MEMBERS_CREATE_BOXES)',
    }),
  ),
  {
    methods: ['PUT'],
    path: '/api/v1/checkouts',
    level: 'member',
    why: "a member's computer reporting its own checkouts (the procedure refuses another machine's, and a member's session)",
  },
  {
    methods: ['POST'],
    path: '/api/v1/boxes/:id/account',
    level: 'member',
    why: "moves a box onto another of its owner's subscriptions (the procedure refuses anyone else's)",
  },
  {
    methods: ['POST'],
    path: '/api/v1/boxes/:id/skills/sync',
    level: 'admin',
    why: 'driven from the skills library, which admins manage',
  },
  {
    methods: ['POST'],
    path: '/api/v1/boxes/:id/mcp/sync',
    level: 'member',
    why: 'applies only what the MCP bindings already decide, as `agentbox-ctl mcp sync` in the box does',
  },
  {
    methods: ['PUT'],
    path: '/api/v1/boxes/:id/file',
    level: 'member',
    why: "a copy into a box's engine for a computer that cannot dial it (the route also asks for the owner)",
  },
  {
    methods: ['POST'],
    path: '/api/v1/boxes/:id/:action',
    level: 'member',
    why: "a box's lifecycle, rename, agent, checkpoint, backup, upload, open, assign, attach",
  },
  {
    methods: ['POST'],
    path: '/api/v1/boxes/:id/git/:op',
    level: 'member',
    why: 'git in a box of the organization',
  },
  {
    methods: ['POST'],
    path: '/api/v1/boxes/:id/:rest*',
    level: 'member',
    why: "a box's services",
  },
  { methods: ['GET'], path: '/api/v1/boxes/:id/vnc', level: 'member', why: 'VNC into a box' },
  { methods: ['GET'], path: '/boxes/:id/vnc', level: 'member', why: 'VNC into a box' },
  {
    methods: ['POST'],
    path: '/api/v1/approvals/:id/answer',
    level: 'member',
    why: 'any member answers an approval; the answer records who',
  },
  // MCP project requests (docs/mcp-servers-plan.md, Phase 4): a member's create
  // reports its project's requests, and a pending one is an approval any member
  // answers. A yes reaches only that project's boxes, which a member could give
  // any library server with `--mcp` anyway, and never changes a server someone
  // else put in the library.
  {
    methods: ['POST'],
    path: '/api/v1/mcp/requests',
    level: 'member',
    why: "a create reports its project's MCP requests; nothing enters the library",
  },
  {
    methods: ['POST'],
    path: '/api/v1/mcp/requests/:id/answer',
    level: 'member',
    why: "an MCP request is an approval; a yes binds only that project's boxes",
  },
  {
    methods: ['POST', 'DELETE'],
    path: '/api/v1/managers/:rest*',
    level: 'member',
    why: 'manager sessions',
  },
  {
    methods: ['POST'],
    path: '/api/v1/workspaces/:id/managers/:rest*',
    level: 'member',
    why: 'starting or registering a manager session',
  },

  // Writes a member may make: POSTs that change nothing, and the MCP transport.
  {
    methods: ['POST'],
    path: '/api/v1/workspaces/:id/tasks',
    level: 'member',
    why: "any member adds a task to anyone's list (a box or manager target stays an admin's, checked by the procedure)",
  },
  {
    methods: ['POST'],
    path: '/api/v1/projects/:id/create-preflight',
    level: 'member',
    why: 'read-only: checks a create before it is submitted',
  },
  {
    methods: ['POST'],
    path: '/api/v1/providers/:id/size-check',
    level: 'member',
    why: 'read-only: checks a size is offered',
  },
  {
    methods: ['POST'],
    path: '/api/v1/settings/git-accounts/check',
    level: 'member',
    why: 'read-only: checks the token in the body against GitHub',
  },
  // A member's own account: their profile, second factors and leaving.
  { methods: ['PATCH'], path: '/api/v1/me', level: 'member', why: 'your own name' },
  {
    methods: ['POST', 'DELETE'],
    path: '/api/v1/me/github',
    level: 'member',
    why: 'your own GitHub link',
  },
  {
    methods: ['PUT'],
    path: '/api/v1/me/git-identity',
    level: 'member',
    why: 'your own commit identity',
  },
  {
    methods: ['PUT'],
    path: '/api/v1/settings/box-instructions',
    level: 'member',
    why: "your own box instructions (the procedure writes only the caller's)",
  },
  {
    methods: ['POST'],
    path: '/api/v1/me/two-factor/disable',
    level: 'member',
    why: 'your own second factor',
  },
  {
    methods: ['POST'],
    path: '/api/v1/me/two-factor/backup-codes',
    level: 'member',
    why: 'your own backup codes',
  },
  {
    methods: ['POST'],
    path: '/api/v1/me/passkeys/authorize',
    level: 'member',
    why: 'confirming your password before adding your own passkey',
  },
  {
    methods: ['POST'],
    path: '/api/v1/members/leave',
    level: 'member',
    why: 'leaving gives up access',
  },
  {
    methods: ['POST'],
    path: '/api/v1/organizations/active',
    level: 'member',
    why: 'switching between organizations you belong to',
  },
  // Owner only: roles. Admins invite and remove admins and members (the default).
  {
    methods: ['PATCH'],
    path: '/api/v1/members/:id',
    level: 'owner',
    why: 'changing a role',
  },
  {
    methods: ['POST'],
    path: '/api/v1/members/sign-in-link',
    level: 'owner',
    why: 'signs in as any member; the procedure also wants the API key with the admin token',
  },
  {
    methods: ['GET'],
    path: '/api/v1/invitations',
    level: 'admin',
    why: 'who was invited, by whom: the invitation managers only',
  },
  // MCP clients over OAuth (app/(mcp-clients)/): everyone approves and revokes
  // their own; the procedures decide whose grant a revoke may touch.
  {
    methods: ['POST'],
    path: '/api/v1/mcp-clients/authorize/check',
    level: 'member',
    why: 'reads an authorization request for the consent screen; a POST only to keep its PKCE challenge out of URLs',
  },
  {
    methods: ['POST'],
    path: '/api/v1/mcp-clients/authorize',
    level: 'member',
    why: 'a member approves an MCP client as themselves; it acts with their role',
  },
  {
    methods: ['POST'],
    path: '/api/v1/mcp-clients/:id/revoke',
    level: 'member',
    why: 'revoking your own MCP client (the procedure checks whose it is)',
  },
  {
    methods: '*',
    path: '/api/mcp',
    level: 'member',
    why: 'the MCP transport: its tools read, and their proposals wait for an approval',
  },
];

function segments(path: string): string[] {
  return path.split('/').filter(Boolean);
}

/** Whether `pattern` (`/a/:id/b`, `/a/:rest*`) matches `pathname`. */
export function pathMatches(pattern: string, pathname: string): boolean {
  const p = segments(pattern);
  const s = segments(pathname);
  for (let i = 0; i < p.length; i++) {
    const seg = p[i]!;
    if (seg.startsWith(':') && seg.endsWith('*')) return s.length > i;
    if (i >= s.length) return false;
    if (!seg.startsWith(':') && seg !== s[i]) return false;
  }
  return p.length === s.length;
}

function ruleFor(method: string, pathname: string): AccessRule | undefined {
  // Next answers HEAD by running the GET handler (headers included, such as a
  // redirect's location), so a GET rule must hold for HEAD too.
  const upper = method.toUpperCase();
  const m = upper === 'HEAD' ? 'GET' : upper;
  return ACCESS_EXCEPTIONS.find(
    (r) => (r.methods === '*' || r.methods.includes(m)) && pathMatches(r.path, pathname),
  );
}

let rpcIndex: Map<string, { method: string; path: string }> | undefined;

/** `/api/rpc/devices/list` -> the REST method and path of the same procedure. */
function restOfRpc(pathname: string): { method: string; path: string } | undefined {
  rpcIndex ??= new Map(
    contractRoutes(hubApiContract).map((r) => [
      `/api/rpc${r.rpcPath}`,
      // `{id}` stands for one segment, which `:id` in a rule matches.
      { method: r.method, path: `/api/v1${r.path.replace(/\{[^}]+\}/g, '_')}` },
    ]),
  );
  return rpcIndex.get(pathname);
}

/**
 * The least role a request needs. `publicPath` (from `lib/api-surface.ts`)
 * needs none. An `/api/rpc` call needs what its REST twin needs; an unknown
 * procedure needs an admin (oRPC then answers 404).
 */
export function requiredLevel(
  method: string,
  pathname: string,
  opts: { publicPath?: boolean } = {},
): AccessLevel {
  if (opts.publicPath) return 'public';
  if (pathname === '/api/rpc' || pathname.startsWith('/api/rpc/')) {
    const rest = restOfRpc(pathname);
    return rest ? requiredLevel(rest.method, rest.path) : 'admin';
  }
  const rule = ruleFor(method, pathname);
  if (rule) return rule.level;
  return READ_METHODS.has(method.toUpperCase()) ? 'member' : 'admin';
}

/** Whether `role` may make the request. */
export function roleAllows(role: MemberRole, level: AccessLevel): boolean {
  return level === 'public' || isRoleHigherOrEqual(role, level);
}

/**
 * Writes left open to someone who owes their organization a second factor:
 * setting one up (better-auth's `/api/auth/*` is outside the gate anyway),
 * their own profile, leaving, joining, switching, and lifting the requirement
 * (`PATCH /organization` refuses anything else in that state itself).
 */
const OPEN_WHILE_TWO_FACTOR_OWED: readonly { method: string; path: string }[] = [
  { method: 'PATCH', path: '/api/v1/me' },
  { method: 'POST', path: '/api/v1/me/two-factor/disable' },
  { method: 'POST', path: '/api/v1/me/two-factor/backup-codes' },
  { method: 'POST', path: '/api/v1/me/passkeys/authorize' },
  { method: 'POST', path: '/api/v1/members/leave' },
  { method: 'POST', path: '/api/v1/invitations/accept' },
  { method: 'POST', path: '/api/v1/organizations/active' },
  { method: 'PATCH', path: '/api/v1/organization' },
];

/**
 * Reads open to members that still wait for a second factor: custody holds
 * credentials and keys, so its manifest stays closed until they enrol, as it
 * was while custody was admin-only.
 */
const CLOSED_WHILE_TWO_FACTOR_OWED: readonly string[] = [
  '/api/v1/custody',
  '/api/v1/custody/:path*',
];

/**
 * What happens to a request of someone owing a second factor:
 * - `refuse`: every write but the ones above, and every read above a member's
 *   level (logins in progress) and custody: until they enrol they act as a
 *   member, the least they could be;
 * - `as-member`: everything else goes through with the role lowered to member,
 *   so payload redaction and links follow that role too;
 * - `as-is`: the writes above keep the real role (an owner lifting the
 *   requirement needs to be an owner).
 * RPC calls are decided by their REST twin.
 */
export function twoFactorOwedDecision(
  method: string,
  pathname: string,
): 'refuse' | 'as-member' | 'as-is' {
  if (pathname === '/api/rpc' || pathname.startsWith('/api/rpc/')) {
    const rest = restOfRpc(pathname);
    return rest ? twoFactorOwedDecision(rest.method, rest.path) : 'refuse';
  }
  const m = method.toUpperCase();
  if (OPEN_WHILE_TWO_FACTOR_OWED.some((r) => r.method === m && pathMatches(r.path, pathname))) {
    return 'as-is';
  }
  if (!READ_METHODS.has(m)) return 'refuse';
  if (CLOSED_WHILE_TWO_FACTOR_OWED.some((p) => pathMatches(p, pathname))) return 'refuse';
  return requiredLevel(m, pathname) === 'member' ? 'as-member' : 'refuse';
}
