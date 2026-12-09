import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contractRoutes, hubApiContract } from '@agentbox/hub-api';
import {
  ACCESS_EXCEPTIONS,
  pathMatches,
  requiredLevel,
  roleAllows,
  twoFactorOwedDecision,
} from '../lib/access-policy';
import { API_PUBLIC, OAUTH_UNGATED_PREFIXES } from '../lib/api-surface';
import { MEMBERS_CREATE_BOXES } from '../lib/permissions';
import { config } from '../proxy';

// Every route.ts the hub serves, with the role the gate demands for each method
// it exports. The fixture is the table the owner reviews: a new route, or a
// changed rule, shows up there. Regenerate with UPDATE_GOLDEN=1.

const APP = join(import.meta.dirname, '..', 'app');
const FIXTURE = join(import.meta.dirname, 'fixtures', 'access-policy.txt');
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

interface RouteFile {
  file: string;
  /** `/api/v1/boxes/:id`, `/api/v1/custody/:path*` */
  pattern: string;
  methods: string[];
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.name === 'route.ts' ? [join(dir, e.name)] : [],
  );
}

function routeFiles(): RouteFile[] {
  return walk(APP).map((file) => {
    const segs = relative(APP, file).split(sep).slice(0, -1);
    const pattern =
      '/' +
      segs
        .filter((s) => !/^\(.*\)$/.test(s))
        .map((s) => {
          const catchAll = /^\[{1,2}\.\.\.(\w+)\]{1,2}$/.exec(s);
          if (catchAll) return `:${catchAll[1]}*`;
          const param = /^\[(\w+)\]$/.exec(s);
          return param ? `:${param[1]}` : s;
        })
        .join('/');
    const src = readFileSync(file, 'utf8');
    const methods = METHODS.filter((m) =>
      new RegExp(`export (async )?(function|const) ${m}\\b`).test(src),
    );
    return { file: relative(APP, file), pattern, methods };
  });
}

/** A concrete path the pattern matches. */
function sample(pattern: string): string {
  return pattern.replace(/:(\w+)\*/g, 'a/b').replace(/:(\w+)/g, '$1-1');
}

const matcher = new RegExp(`^${config.matcher[0]}$`);
/** Paths the gate never sees: better-auth's own, and the relay's (vercel's catch-all). */
const gated = (path: string) => matcher.test(path);

const routes = routeFiles();

describe('every route is decided by the access table', () => {
  it('finds the route files', () => {
    expect(routes.length).toBeGreaterThan(150);
    for (const r of routes) expect(r.methods.length, r.file).toBeGreaterThan(0);
  });

  it('matches the reviewed table', () => {
    const lines = routes
      .flatMap((r) =>
        r.methods.map((m) => {
          const path = sample(r.pattern);
          const level = gated(path)
            ? requiredLevel(m, path, { publicPath: API_PUBLIC.has(path) })
            : 'outside-gate';
          return `${m.padEnd(6)} ${r.pattern.padEnd(58)} ${level}`;
        }),
      )
      .sort();
    const text = `${lines.join('\n')}\n`;
    if (process.env.UPDATE_GOLDEN === '1') writeFileSync(FIXTURE, text);
    expect(text).toBe(readFileSync(FIXTURE, 'utf8'));
  });

  it('only better-auth and the MCP OAuth endpoints are outside the gate, and the relay half of the catch-all', () => {
    const outside = routes.filter((r) => !gated(sample(r.pattern))).map((r) => r.pattern);
    // The OAuth protocol endpoints take no cookie and no hub credential (lib/api-surface.ts).
    const oauth = outside.filter((p) => OAUTH_UNGATED_PREFIXES.some((pre) => p.startsWith(pre)));
    expect(outside.filter((p) => !oauth.includes(p))).toEqual(['/api/auth/:all*']);
    expect(oauth.sort()).toEqual([
      '/.well-known/oauth-authorization-server/:path*',
      '/.well-known/oauth-protected-resource/:path*',
      '/api/oauth/register',
      '/api/oauth/revoke',
      '/api/oauth/token',
    ]);
    // `app/[...path]` (vercel) is the relay only for the prefixes the matcher
    // leaves out; any other path it serves is a page, and gated as one.
    expect(gated('/remote/x')).toBe(false);
    expect(gated('/admin/x')).toBe(false);
    expect(gated('/some-page')).toBe(true);
  });

  it('has no stale exception: each one matches a route and a method it serves', () => {
    for (const rule of ACCESS_EXCEPTIONS) {
      const hit = routes.some(
        (r) =>
          pathMatches(rule.path, sample(r.pattern)) &&
          (rule.methods === '*' || rule.methods.some((m) => r.methods.includes(m))),
      );
      expect(hit, `${rule.path} matches no route`).toBe(true);
    }
  });

  it('decides an /api/rpc call as its REST twin', () => {
    for (const r of contractRoutes(hubApiContract)) {
      const rest = `/api/v1${r.path.replace(/\{[^}]+\}/g, 'x')}`;
      const pub = API_PUBLIC.has(`/api/rpc${r.rpcPath}`);
      expect(requiredLevel('POST', `/api/rpc${r.rpcPath}`, { publicPath: pub }), r.name).toBe(
        requiredLevel(r.method, rest, { publicPath: API_PUBLIC.has(rest) }),
      );
    }
    expect(requiredLevel('POST', '/api/rpc/devices/clearPending')).toBe('owner');
    expect(requiredLevel('POST', '/api/rpc/devices/approve')).toBe('member');
    expect(requiredLevel('POST', '/api/rpc/devices/list')).toBe('member');
    expect(requiredLevel('POST', '/api/rpc/nope/nothing')).toBe('admin');
  });
});

describe('the rules', () => {
  it('holds every GET rule for HEAD too (Next runs the GET handler for HEAD)', () => {
    const getRules = ACCESS_EXCEPTIONS.filter(
      (r) => r.methods === '*' || r.methods.includes('GET'),
    );
    expect(getRules.length).toBeGreaterThan(0);
    for (const r of getRules) {
      const path = sample(r.path);
      expect(requiredLevel('HEAD', path), `HEAD ${r.path}`).toBe(r.level);
      expect(requiredLevel('HEAD', path)).toBe(requiredLevel('GET', path));
    }
  });

  it('reads need a member, writes an admin', () => {
    expect(requiredLevel('GET', '/api/v1/boxes')).toBe('member');
    expect(requiredLevel('HEAD', '/api/v1/boxes')).toBe('member');
    // POST /boxes is a create, which members may make (MEMBERS_CREATE_BOXES).
    for (const m of ['PUT', 'PATCH', 'DELETE']) {
      expect(requiredLevel(m, '/api/v1/boxes')).toBe('admin');
    }
    expect(requiredLevel('POST', '/api/v1/settings/git-identity')).toBe('admin');
    expect(requiredLevel('GET', '/api/events')).toBe('member');
    expect(requiredLevel('GET', '/api/jobs/j1/logs')).toBe('member');
    // A server action posts to the page's own path.
    expect(requiredLevel('POST', '/boxes/b1')).toBe('admin');
    expect(requiredLevel('GET', '/boxes/b1')).toBe('member');
  });

  it('keeps members off secrets; everyone enrolls their own computers', () => {
    // Everyone enrolls their own computers; every device is an owner's.
    expect(requiredLevel('POST', '/api/v1/devices/approve')).toBe('member');
    expect(requiredLevel('POST', '/api/v1/devices/d1/revoke')).toBe('member');
    expect(requiredLevel('DELETE', '/api/v1/devices/pending')).toBe('owner');
    expect(requiredLevel('POST', '/api/v1/devices/d1/confirm-owner')).toBe('owner');
    expect(requiredLevel('GET', '/api/v1/devices/pending')).toBe('member');
    // Custody is member level; the routes decide per path (custody-slots.ts).
    expect(requiredLevel('GET', '/api/v1/custody')).toBe('member');
    expect(requiredLevel('PUT', '/api/v1/custody/agents/claude/creds')).toBe('member');
    expect(requiredLevel('DELETE', '/api/v1/custody/agents/claude/creds')).toBe('member');
    expect(requiredLevel('PUT', '/api/v1/custody/blob/projects/x/seed/y')).toBe('member');
    expect(twoFactorOwedDecision('GET', '/api/v1/custody')).toBe('refuse');
    expect(twoFactorOwedDecision('GET', '/api/v1/custody/blob/skills/x')).toBe('refuse');
    expect(requiredLevel('GET', '/api/v1/boxes/b1/web')).toBe('member');
  });

  it('lets a member work on any box, answer approvals and VNC, but not create', () => {
    for (const [m, p] of [
      ['POST', '/api/v1/boxes/b1/stop'],
      ['POST', '/api/v1/boxes/b1/assign'],
      ['POST', '/api/v1/boxes/b1/attach'],
      ['POST', '/api/v1/boxes/b1/git/push'],
      ['POST', '/api/v1/boxes/b1/services/restart'],
      ['GET', '/api/v1/boxes/b1/vnc'],
      ['GET', '/boxes/b1/vnc'],
      ['POST', '/api/v1/approvals/a1/answer'],
      ['POST', '/api/v1/managers/m1/stop'],
      ['POST', '/api/v1/workspaces/w1/managers/start'],
    ] as const) {
      expect([m, p, requiredLevel(m, p)]).toEqual([m, p, 'member']);
    }
    // A box runs on its owner's subscription and git identity, so members create
    // boxes (MEMBERS_CREATE_BOXES) and move a box between its owner's accounts.
    expect(MEMBERS_CREATE_BOXES).toBe(true);
    expect(requiredLevel('POST', '/api/v1/boxes')).toBe('member');
    expect(requiredLevel('POST', '/api/v1/boxes/b1/clone')).toBe('member');
    expect(requiredLevel('POST', '/api/v1/projects/p1/restore')).toBe('member');
    expect(requiredLevel('POST', '/api/v1/boxes/b1/account')).toBe('member');
    // A member's computer reports its own checkouts, or host-reach never routes to it.
    expect(requiredLevel('PUT', '/api/v1/checkouts')).toBe('member');
    expect(requiredLevel('PUT', '/api/v1/accounts/policy')).toBe('admin');
    expect(requiredLevel('POST', '/api/v1/jobs/j1/login-code')).toBe('admin');
  });

  it('lets a member make the read-only POSTs and use MCP', () => {
    expect(requiredLevel('POST', '/api/v1/projects/p1/create-preflight')).toBe('member');
    expect(requiredLevel('POST', '/api/v1/providers/hetzner/size-check')).toBe('member');
    expect(requiredLevel('POST', '/api/mcp')).toBe('member');
  });

  it('needs nothing on a public path', () => {
    expect(requiredLevel('POST', '/api/v1/devices/code', { publicPath: true })).toBe('public');
    expect(roleAllows('member', 'public')).toBe(true);
  });

  it('matches patterns segment by segment', () => {
    expect(pathMatches('/a/:id/b', '/a/1/b')).toBe(true);
    expect(pathMatches('/a/:id/b', '/a/1/b/c')).toBe(false);
    expect(pathMatches('/a/:id', '/a')).toBe(false);
    expect(pathMatches('/a/:rest*', '/a')).toBe(false);
    expect(pathMatches('/a/:rest*', '/a/b/c')).toBe(true);
  });
});
