// The pages hide a control by permission (lib/permissions.ts), the gate refuses a
// request by route (lib/access-policy.ts, which a page cannot import: it pulls in
// the whole contract). They must agree: a control a role sees always works, and
// one it doesn't see would have been refused.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contractRoutes, hubApiContract } from '@agentbox/hub-api';
import { pathMatches, requiredLevel, roleAllows } from '../lib/access-policy';
import { deniedReason, hasPermission, type MemberRole, type Permission } from '../lib/permissions';

/** Permission a control asks `useDenied` for -> what that control calls. */
const CONTROLS: Partial<Record<Permission, readonly string[]>> = {
  answerApprovals: ['POST /approvals/a/answer'],
  manageBenchmarks: [
    'PUT /perf/share',
    'POST /perf/share/send',
    'DELETE /perf/share',
    'POST /bench/lab/runs',
    'PUT /bench/lab/schedule',
    'POST /bench/lab/runs/r/send',
  ],
  manageSubscriptions: ['PUT /accounts/policy'],
  manageOwnSubscriptions: [
    'POST /accounts',
    'POST /accounts/import',
    'POST /accounts/claude/x/renew',
    'DELETE /accounts/claude/x',
    'PUT /accounts/default',
    'POST /accounts/claude/x/login',
    'GET /accounts/claude/x/login',
    'POST /accounts/claude/x/login/code',
    'DELETE /accounts/claude/x/login',
  ],
  shareUsage: ['POST /usage/share', 'DELETE /usage/share/x'],
  readCustody: ['GET /custody'],
  manageSettings: [
    'PUT /settings/git-identity',
    'POST /hosts',
    'DELETE /hosts/a',
    'POST /hosts/a/bake',
    'POST /providers/docker/prepare',
    'POST /providers/e2b/credentials',
  ],
  enrollDevices: ['POST /devices/approve', 'POST /devices/deny', 'GET /devices/pending'],
  manageDevices: ['DELETE /devices/pending', 'POST /devices/d/confirm-owner'],
  manageBoxes: [
    'POST /boxes/b/stop',
    'POST /boxes/b/rename',
    'POST /boxes/b/git/push',
    'POST /boxes/b/services/restart',
    'POST /boxes/b/backup',
    'POST /boxes/b/open',
    'GET /boxes/b/vnc',
  ],
  createBoxes: ['POST /boxes', 'POST /boxes/b/clone', 'POST /projects/p/restore'],
  switchBoxAccounts: ['POST /boxes/b/account'],
  manageProjects: ['POST /projects', 'DELETE /projects/p', 'GET /folders'],
  manageMcp: [
    'PUT /mcp/servers/x',
    'PATCH /mcp/servers/x',
    'DELETE /mcp/servers/x',
    'PUT /mcp/servers/x/secrets',
    'POST /mcp/servers/x/test',
    'POST /mcp/servers/x/oauth/start',
    'DELETE /mcp/servers/x/oauth',
    'PUT /skill-bindings',
  ],
  manageSkills: [
    'POST /skills',
    'PATCH /skills/x',
    'POST /skills/x/approve',
    'POST /skills/x/refresh',
    'PUT /skill-skips/x',
    'DELETE /skill-skips/x',
    'PUT /skill-bindings',
    'POST /boxes/b/skills/sync',
  ],
  manageOwnSkills: [
    'DELETE /skills/x',
    'PUT /skills/x/skill-md',
    'POST /skills/x/team',
    'DELETE /skills/x/team',
  ],
};
/** Held to a stricter rule by the procedure itself than by the gate. */
const PROCEDURE_RULES: readonly Permission[] = ['actOnMachines'];

// Otherwise a mistyped path would pass on the gate's default level.
const ROUTES = contractRoutes(hubApiContract);
const isRoute = (method: string, path: string): boolean =>
  ROUTES.some((r) => r.method === method && pathMatches(r.path.replace(/\{[^}]+\}/g, ':p'), path));

const ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];

function* uiFiles(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile() && e.name.endsWith('.tsx')) yield join(e.parentPath, e.name);
  }
}

describe('the controls a role sees', () => {
  for (const [permission, calls] of Object.entries(CONTROLS) as [Permission, string[]][]) {
    it(`${permission} matches the gate`, () => {
      for (const call of calls) {
        const [method, path] = call.split(' ') as [string, string];
        expect([call, isRoute(method, path)]).toEqual([call, true]);
        const level = requiredLevel(method, `/api/v1${path}`);
        for (const role of ROLES) {
          expect([call, role, hasPermission(role, permission)]).toEqual([
            call,
            role,
            roleAllows(role, level),
          ]);
        }
      }
    });
  }

  it('lists every permission a page asks for', () => {
    const asked = new Set<string>();
    for (const root of ['app', 'components']) {
      for (const f of uiFiles(join(import.meta.dirname, '..', root))) {
        for (const m of readFileSync(f, 'utf8').matchAll(
          /(?:useDenied\(|<DeniedNote permission=)['"](\w+)['"]/g,
        )) {
          asked.add(m[1]!);
        }
      }
    }
    const known = new Set<string>([...Object.keys(CONTROLS), ...PROCEDURE_RULES]);
    expect([...asked].filter((p) => !known.has(p))).toEqual([]);
    expect(asked.size).toBeGreaterThan(0);
  });

  it('names the least role that may', () => {
    expect(deniedReason('member', 'manageSkills')).toBe('Needs the Admin role');
    expect(deniedReason('admin', 'manageDevices')).toBe('Needs the Owner role');
    expect(deniedReason('owner', 'manageDevices')).toBeUndefined();
  });
});

/** The pages' own source: not routes, handlers or backends. */
function* pageSource(): Generator<[string, string]> {
  for (const root of ['app', 'components', 'lib']) {
    const dir = join(import.meta.dirname, '..', root);
    for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
      if (!e.isFile() || !/\.tsx?$/.test(e.name)) continue;
      const f = join(e.parentPath, e.name);
      const text = readFileSync(f, 'utf8');
      if (/^['"]use (client|server)['"]/.test(text) || f.endsWith('.tsx')) yield [f, text];
    }
  }
}

describe('client code', () => {
  it('takes only types from the contract: its values come from @agentbox/hub-api/forms', () => {
    const bad = [...pageSource()].filter(([, t]) =>
      /^import (?!type\b)[^;]*from '@agentbox\/hub-api'/m.test(t),
    );
    expect(bad.map(([f]) => f)).toEqual([]);
  });

  it('calls the API through hubRpc: no plain fetch, no server action', () => {
    const bad = [...pageSource()].filter(
      ([, t]) => /\bfetch\(/.test(t) || /^\s*['"]use server['"]/m.test(t),
    );
    expect(bad.map(([f]) => f)).toEqual([]);
  });
});
