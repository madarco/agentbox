// Golden responses of the /api/v1/accounts routes: status, body and error
// envelope for every success and error path, recorded from the hand-written
// routes before they moved onto the oRPC contract. The fixture is the proof the
// move changed nothing on the wire; regenerate it only on a deliberate change
// (`UPDATE_GOLDEN=1 pnpm vitest run test/accounts-routes-golden.test.ts`).
//
// The account backend is the real one over a scratch store and config; the
// sign-in backend is a stub that echoes what it was handed, since the routes only
// pass the request through to it.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// Config paths are fixed from $HOME at import: move HOME before any import.
const HOME = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync: mk } = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir: td } = require('node:os') as typeof import('node:os');
  const home = mk(`${td()}/agentbox-acct-golden-`);
  process.env.HOME = home;
  return home;
});
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

// The hand-written routes reach the backend through this module, whose real
// one pulls in the Next-only `@/lib/boxes/source`.
vi.mock('../app/(dashboard)/api/v1/lib/backend', () => ({
  backendOrNull: () => globalThis.__AGENTBOX_HUB_BACKEND ?? null,
}));

import {
  AGENT_SYNC_SPECS,
  encodePastedSecret,
  upsertAccount,
  writeAccountSecret,
} from '@agentbox/sandbox-core';
import type { HubBackend } from '../lib/boxes/backend-types';
import type { AccountLoginBackend, AccountLoginView } from '../app/(subscriptions)/lib/types';
import { accountLoginView } from '../app/(subscriptions)/lib/account-login';
import type { AccountLimits, LimitsSource } from '../app/(subscriptions)/lib/account-limits';
import { createAccountBackend } from '../app/(subscriptions)/lib/accounts';
import type { HistoryAccountAuth } from '../app/(history)/lib/history';
import { dispatchAccounts } from './_accounts-dispatch';

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'accounts-routes.golden.json',
);

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const DAY = 24 * 60 * 60_000;
const LOGIN = JSON.stringify({ claudeAiOauth: { refreshToken: 'r', expiresAt: 1 } });
const SETUP = 'sk-ant-oat01-' + 'q'.repeat(24);
const API_KEY = 'sk-ant-api03-' + 'k'.repeat(24);

const STATE = join(HOME, 'golden-state');
const STORE = { path: join(STATE, 'accounts.json'), stateDir: STATE, specs: AGENT_SYNC_SPECS };
const PROJECT = join(HOME, 'proj');
const NOT_PROJECT = join(HOME, 'plain');

const LIMITS: Record<string, AccountLimits> = {
  'claude/work': {
    windows: [
      {
        id: 'five_hour',
        label: '5-hour',
        pct: 42,
        resetsAt: '2026-12-01T15:00:00.000Z',
        windowMinutes: 300,
      },
      { id: 'seven_day', label: 'Weekly', pct: 100 },
    ],
    atLimit: true,
    updatedAt: '2026-12-01T11:50:00.000Z',
    source: 'usage-api',
    stale: true,
  },
};

const EVIDENCE: Record<string, HistoryAccountAuth> = {
  'claude/broken': {
    boxes: [
      {
        box: 'b-broken',
        failedAt: '2026-11-30T10:00:00.000Z',
        error: 'authentication_failed',
        source: 'transcript',
        okAt: null,
      },
    ],
  },
};

let boxes: Array<{ name: string; agents?: string[]; accounts?: Record<string, string> }> = [];
let volumeAnswer: { removed: boolean; error?: string } = { removed: true };

/** The sign-in stub: answers a view that carries what the route handed it. */
function loginStub(): AccountLoginBackend {
  const refuse = (agent: string, id: string) => {
    if (agent !== 'claude' && agent !== 'codex') {
      return { ok: false as const, code: 'not_found' as const, error: 'unknown agent' };
    }
    if (id === 'boom') throw new Error('the sign-in store is unreadable');
    return null;
  };
  const view = (
    agent: string,
    id: string,
    st: Parameters<typeof accountLoginView>[2],
    renew: Parameters<typeof accountLoginView>[3] = null,
  ): AccountLoginView =>
    accountLoginView(
      '0123456789abcdef',
      { agent, account: id, mode: 'add', createdAt: '2026-12-01T11:00:00.000Z' },
      st,
      renew,
    );
  const echo = (o: Record<string, unknown>) => JSON.stringify(o);
  return {
    startAccountLogin(agent, id, input) {
      const r = refuse(agent, id);
      if (r) return Promise.resolve(r);
      const b = (input ?? {}) as { mode?: unknown; replace?: unknown };
      if (b.mode !== undefined && b.mode !== 'add' && b.mode !== 'renew') {
        return Promise.resolve({
          ok: false,
          code: 'invalid_request',
          error: `start ${echo({ mode: b.mode, replace: b.replace })}`,
        });
      }
      return Promise.resolve({
        ok: true,
        value: view(agent, id, {
          phase: 'awaiting-code',
          url: 'https://claude.example/oauth',
          input: { kind: 'code' },
          lastError: `start ${echo({ mode: b.mode, replace: b.replace })}`,
          updatedAt: '2026-12-01T11:00:01.000Z',
          pid: 1,
        }),
      });
    },
    getAccountLogin(agent, id, session) {
      const r = refuse(agent, id);
      if (r) return Promise.resolve(r);
      if (session === 'nope') {
        return Promise.resolve({ ok: false, code: 'invalid_request', error: 'bad session id' });
      }
      return Promise.resolve({
        ok: true,
        value: view(agent, id, {
          phase: 'error',
          error: `get ${echo({ session })}`,
          identity: { email: 'w@example.com', org: 'Acme', plan: 'max' },
          mismatch: { stored: { email: 'a@example.com' }, signedIn: { email: 'b@example.com' } },
          updatedAt: '2026-12-01T11:00:02.000Z',
          pid: 1,
        }),
      });
    },
    submitAccountLoginCode(agent, id, input) {
      const r = refuse(agent, id);
      if (r) return Promise.resolve(r);
      const b = (input ?? {}) as { code?: unknown; session?: unknown };
      if (typeof b.code !== 'string' || !b.code) {
        return Promise.resolve({ ok: false, code: 'invalid_request', error: 'code is required' });
      }
      return Promise.resolve({
        ok: true,
        value: view(
          agent,
          id,
          {
            phase: 'signed-in',
            userCode: 'ABCD-EFGH',
            identity: { email: 'w@example.com' },
            updatedAt: '2026-12-01T11:00:03.000Z',
            pid: 1,
          },
          {
            pushed: 1,
            failed: 1,
            output: [`code ${echo({ code: b.code, session: b.session })}`],
            error: 'one box failed',
            at: '2026-12-01T11:00:03.000Z',
          },
        ),
      });
    },
    cancelAccountLogin(agent, id, session) {
      const r = refuse(agent, id);
      if (r) return Promise.resolve(r);
      return Promise.resolve({
        ok: true,
        value: view(agent, id, {
          phase: 'error',
          error: `cancelled ${echo({ session })}`,
          updatedAt: '2026-12-01T11:00:04.000Z',
          pid: 1,
        }),
      });
    },
  };
}

function installBackend(): void {
  const limits: LimitsSource = {
    limitsFor: (agent, id) => Promise.resolve(LIMITS[`${agent}/${id}`]),
    forget: () => {},
  };
  const accounts = createAccountBackend({
    store: STORE,
    boxes: () => Promise.resolve(boxes),
    limits,
    removeVolume: () => Promise.resolve(volumeAnswer),
    configHome: HOME,
    machineId: () => 'm-hub',
    authEvidence: (sub) => Promise.resolve(EVIDENCE[sub] ?? null),
    secretWrittenAt: () => Promise.resolve(0),
    runPropagate: (_agent, id) =>
      Promise.resolve(
        id === 'broken'
          ? { exitCode: 1, output: 'docker: no such volume\nfan-out died\n' }
          : { exitCode: 0, output: 'b-work: pushed\nb-gone: failed\n{"pushed":1,"failed":1}\n' },
      ),
    now: () => NOW,
    custody: () => null,
  });
  globalThis.__AGENTBOX_HUB_BACKEND = { ...accounts, ...loginStub() } as unknown as HubBackend;
}

async function seed(): Promise<void> {
  rmSync(STATE, { recursive: true, force: true });
  mkdirSync(STATE, { recursive: true });
  mkdirSync(join(PROJECT, '.git'), { recursive: true });
  mkdirSync(NOT_PROJECT, { recursive: true });
  const at = new Date(NOW - 10 * DAY).toISOString();
  await upsertAccount({ agent: 'claude', id: 'work', kind: 'login', createdAt: at }, STORE);
  await writeAccountSecret('claude', 'work', LOGIN, STORE);
  await upsertAccount(
    {
      agent: 'claude',
      id: 'team',
      kind: 'login',
      createdAt: at,
      identity: { email: 't@example.com', org: 'Acme', plan: 'team' },
    },
    STORE,
  );
  await writeAccountSecret('claude', 'team', LOGIN, STORE);
  await upsertAccount({ agent: 'claude', id: 'idle', kind: 'login', createdAt: at }, STORE);
  await upsertAccount({ agent: 'claude', id: 'broken', kind: 'login', createdAt: at }, STORE);
  await writeAccountSecret('claude', 'broken', LOGIN, STORE);
  await upsertAccount(
    {
      agent: 'claude',
      id: 'ci',
      kind: 'setup-token',
      createdAt: new Date(NOW - 350 * DAY).toISOString(),
    },
    STORE,
  );
  await writeAccountSecret(
    'claude',
    'ci',
    encodePastedSecret({ kind: 'setup-token', token: SETUP }),
    STORE,
  );
  boxes = [
    { name: 'b-work', agents: ['claude'], accounts: { claude: 'work' } },
    { name: 'b-default', agents: ['claude'] },
  ];
}

interface Call {
  method: string;
  path: string;
  body?: unknown;
  rawBody?: string;
  /** A device token's caller: the gate stamps both headers. */
  device?: string;
}

interface Recorded {
  call: string;
  status: number;
  body: unknown;
}

/** The scratch HOME appears in messages and paths; the fixture says `<home>`. */
function normalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normalize);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalize(x)]));
  }
  return typeof v === 'string' ? v.split(HOME).join('<home>') : v;
}

async function scenario(): Promise<Recorded[]> {
  const out: Recorded[] = [];
  const send = async (label: string, c: Call): Promise<unknown> => {
    const headers = new Headers({ 'x-agentbox-actor': 'session' });
    if (c.device) {
      headers.set('x-agentbox-actor', `device:${c.device}`);
      headers.set('x-agentbox-device-id', c.device);
    }
    let body: string | undefined;
    if (c.rawBody !== undefined) body = c.rawBody;
    else if (c.body !== undefined) body = JSON.stringify(c.body);
    if (body !== undefined) headers.set('content-type', 'application/json');
    const req = new Request(`http://hub.test/api/v1${c.path}`, {
      method: c.method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    const res = await dispatchAccounts(req);
    const text = await res.text();
    const parsed: unknown = text === '' ? null : JSON.parse(text);
    out.push({
      call: `${label}: ${c.method} ${c.path.split(encodeURIComponent(HOME)).join('<home>')}`,
      status: res.status,
      body: normalize(parsed),
    });
    return parsed;
  };
  const q = (p: string) => encodeURIComponent(p);

  // No backend (the hosted path): reads answer empty, everything else 503, before
  // any body check.
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  await send('unavailable', { method: 'GET', path: '/accounts' });
  await send('unavailable', { method: 'POST', path: '/accounts', rawBody: '{nope' });
  await send('unavailable', { method: 'POST', path: '/accounts/import', rawBody: '{nope' });
  await send('unavailable', { method: 'GET', path: '/accounts/default' });
  await send('unavailable', { method: 'PUT', path: '/accounts/default', rawBody: '{nope' });
  await send('unavailable', { method: 'GET', path: '/accounts/policy' });
  await send('unavailable', { method: 'PUT', path: '/accounts/policy', rawBody: '{nope' });
  await send('unavailable', { method: 'DELETE', path: '/accounts/claude/work' });
  await send('unavailable', { method: 'POST', path: '/accounts/claude/work/renew' });
  await send('unavailable', { method: 'POST', path: '/accounts/claude/work/login' });
  await send('unavailable', { method: 'GET', path: '/accounts/claude/work/login' });
  await send('unavailable', { method: 'DELETE', path: '/accounts/claude/work/login' });
  await send('unavailable', {
    method: 'POST',
    path: '/accounts/claude/work/login/code',
    rawBody: '{nope',
  });

  await seed();
  installBackend();

  // GET /accounts
  await send('list', { method: 'GET', path: '/accounts' });
  await send('list with project', { method: 'GET', path: `/accounts?project=${q(PROJECT)}` });
  await send('list relative project', { method: 'GET', path: '/accounts?project=rel/dir' });
  await send('list empty project', { method: 'GET', path: '/accounts?project=' });

  // POST /accounts
  await send('add bad json', { method: 'POST', path: '/accounts', rawBody: '{not json' });
  await send('add empty body', { method: 'POST', path: '/accounts', rawBody: '' });
  await send('add array body', { method: 'POST', path: '/accounts', body: [1] });
  await send('add null body', { method: 'POST', path: '/accounts', body: null });
  await send('add numeric agent', { method: 'POST', path: '/accounts', body: { agent: 7 } });
  await send('add unknown agent', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'nope', id: 'x', kind: 'api-key', token: API_KEY },
  });
  await send('add login kind', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', id: 'x', kind: 'login', token: API_KEY },
  });
  await send('add numeric kind', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', id: 'x', kind: 3, token: API_KEY },
  });
  await send('add bad name', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', id: 'bad.name', kind: 'api-key', token: API_KEY },
  });
  await send('add no id', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', kind: 'api-key', token: API_KEY },
  });
  await send('add short token', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', id: 'k', kind: 'api-key', token: 'short' },
  });
  await send('add numeric token', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', id: 'k', kind: 'api-key', token: 12 },
  });
  await send('add api key, normalized name', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', id: 'Work Max', kind: 'api-key', token: API_KEY, extra: 1 },
  });
  await send('add existing', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', id: 'work_max', kind: 'api-key', token: API_KEY },
  });
  await send('replace other kind', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', id: 'ci', kind: 'api-key', token: API_KEY, replace: true },
  });
  await send('replace missing', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', id: 'gone', kind: 'api-key', token: API_KEY, replace: true },
  });
  await send('replace non-boolean', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', id: 'ci', kind: 'setup-token', token: SETUP, replace: 'yes' },
  });
  await send('replace ok', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', id: 'ci', kind: 'setup-token', token: SETUP, replace: true },
  });

  // POST /accounts/import
  await send('import bad json', { method: 'POST', path: '/accounts/import', rawBody: '{x' });
  await send('import empty body', { method: 'POST', path: '/accounts/import', rawBody: '' });
  await send('import items not array', {
    method: 'POST',
    path: '/accounts/import',
    body: { items: 'x' },
  });
  await send('import no items', { method: 'POST', path: '/accounts/import', body: { items: [] } });
  await send('import too many', {
    method: 'POST',
    path: '/accounts/import',
    body: { items: Array.from({ length: 65 }, () => ({})) },
  });
  await send('import other machine as device', {
    method: 'POST',
    path: '/accounts/import',
    device: 'pc-1',
    body: { items: [{ machine: 'pc-1' }, { machine: 'pc-2' }] },
  });
  await send('import device body not object', {
    method: 'POST',
    path: '/accounts/import',
    device: 'pc-1',
    body: 5,
  });
  await send('import as device', {
    method: 'POST',
    path: '/accounts/import',
    device: 'pc-1',
    body: {
      items: [
        {
          agent: 'claude',
          id: 'laptop',
          kind: 'api-key',
          secret: encodePastedSecret({ kind: 'api-key', token: API_KEY + 'x' }),
          machine: 'pc-1',
          machineLabel: 'Laptop',
        },
        { agent: 'claude', id: 'bad.id', kind: 'api-key', secret: 's', machine: 'pc-1' },
        { agent: 7, machine: 'pc-1' },
      ],
    },
  });
  await send('import as owner, refused items', {
    method: 'POST',
    path: '/accounts/import',
    body: { items: [null, 'x', { agent: 'claude', id: 'k', kind: 'login', secret: 'no' }] },
  });
  await send('import as owner', {
    method: 'POST',
    path: '/accounts/import',
    body: {
      items: [
        {
          agent: 'claude',
          id: 'desk',
          kind: 'setup-token',
          secret: encodePastedSecret({ kind: 'setup-token', token: SETUP + 'd' }),
          machine: 'pc-2',
        },
      ],
    },
  });

  // /accounts/default
  await send('defaults', { method: 'GET', path: '/accounts/default' });
  await send('defaults relative project', {
    method: 'GET',
    path: '/accounts/default?project=rel',
  });
  await send('defaults missing project', {
    method: 'GET',
    path: `/accounts/default?project=${q(join(HOME, 'missing'))}`,
  });
  await send('set default bad json', {
    method: 'PUT',
    path: '/accounts/default',
    rawBody: 'nope',
  });
  await send('set default empty', { method: 'PUT', path: '/accounts/default', rawBody: '' });
  await send('set default bad scope', {
    method: 'PUT',
    path: '/accounts/default',
    body: { agent: 'claude', account: 'work', scope: 'box' },
  });
  await send('set default not a project', {
    method: 'PUT',
    path: '/accounts/default',
    body: { agent: 'claude', account: 'work', scope: 'project', project: NOT_PROJECT },
  });
  await send('set default numeric account', {
    method: 'PUT',
    path: '/accounts/default',
    body: { agent: 'claude', account: 5 },
  });
  await send('set default bad id', {
    method: 'PUT',
    path: '/accounts/default',
    body: { agent: 'claude', account: 'Bad Name' },
  });
  await send('set default unknown account', {
    method: 'PUT',
    path: '/accounts/default',
    body: { agent: 'claude', account: 'ghost' },
  });
  await send('set default global', {
    method: 'PUT',
    path: '/accounts/default',
    body: { agent: 'claude', account: 'idle' },
  });
  await send('set default project', {
    method: 'PUT',
    path: '/accounts/default',
    body: { agent: 'claude', account: 'team', scope: 'project', project: PROJECT },
  });
  await send('defaults of project', {
    method: 'GET',
    path: `/accounts/default?project=${q(PROJECT)}`,
  });
  await send('list after defaults', { method: 'GET', path: `/accounts?project=${q(PROJECT)}` });
  await send('clear project default', {
    method: 'PUT',
    path: '/accounts/default',
    body: { agent: 'claude', account: null, scope: 'project', project: PROJECT },
  });

  // /accounts/policy
  await send('policy', { method: 'GET', path: '/accounts/policy' });
  await send('set policy bad json', { method: 'PUT', path: '/accounts/policy', rawBody: '[' });
  await send('set policy empty', { method: 'PUT', path: '/accounts/policy', rawBody: '' });
  await send('set policy invalid', {
    method: 'PUT',
    path: '/accounts/policy',
    body: { onLimit: 'pause' },
  });
  await send('set policy switch', {
    method: 'PUT',
    path: '/accounts/policy',
    body: { onLimit: 'switch' },
  });
  await send('policy after', { method: 'GET', path: '/accounts/policy' });

  // POST /accounts/:agent/:id/renew
  await send('renew unknown agent', { method: 'POST', path: '/accounts/nope/work/renew' });
  await send('renew missing', { method: 'POST', path: '/accounts/claude/ghost/renew' });
  await send('renew pasted', { method: 'POST', path: '/accounts/claude/ci/renew' });
  await send('renew ok', { method: 'POST', path: '/accounts/claude/work/renew', rawBody: '{x' });
  await send('renew failed', { method: 'POST', path: '/accounts/claude/broken/renew' });

  // /accounts/:agent/:id/login
  await send('login start', { method: 'POST', path: '/accounts/claude/work/login' });
  await send('login start body', {
    method: 'POST',
    path: '/accounts/claude/new/login',
    body: { mode: 'add', replace: true, agent: 'codex' },
  });
  await send('login start bad mode', {
    method: 'POST',
    path: '/accounts/claude/work/login',
    body: { mode: 'later' },
  });
  await send('login start bad json', {
    method: 'POST',
    path: '/accounts/claude/work/login',
    rawBody: '{x',
  });
  await send('login start array body', {
    method: 'POST',
    path: '/accounts/claude/work/login',
    body: [1],
  });
  await send('login start unknown agent', { method: 'POST', path: '/accounts/nope/work/login' });
  await send('login start throws', { method: 'POST', path: '/accounts/claude/boom/login' });
  await send('login get', { method: 'GET', path: '/accounts/claude/work/login' });
  await send('login get session', {
    method: 'GET',
    path: '/accounts/claude/work/login?session=0123456789abcdef',
  });
  await send('login get bad session', {
    method: 'GET',
    path: '/accounts/claude/work/login?session=nope',
  });
  await send('login get empty session', {
    method: 'GET',
    path: '/accounts/claude/work/login?session=',
  });
  await send('login get throws', { method: 'GET', path: '/accounts/claude/boom/login' });
  await send('login cancel', { method: 'DELETE', path: '/accounts/claude/work/login' });
  await send('login cancel session', {
    method: 'DELETE',
    path: '/accounts/claude/work/login?session=0123456789abcdef',
  });
  await send('login cancel unknown agent', {
    method: 'DELETE',
    path: '/accounts/nope/work/login',
  });
  await send('login cancel throws', { method: 'DELETE', path: '/accounts/claude/boom/login' });
  await send('code bad json', {
    method: 'POST',
    path: '/accounts/claude/work/login/code',
    rawBody: '{x',
  });
  await send('code empty', {
    method: 'POST',
    path: '/accounts/claude/work/login/code',
    rawBody: '',
  });
  await send('code ok', {
    method: 'POST',
    path: '/accounts/claude/work/login/code',
    body: { code: 'abc#def', session: '0123456789abcdef' },
  });
  await send('code unknown agent', {
    method: 'POST',
    path: '/accounts/nope/work/login/code',
    body: { code: 'x' },
  });
  await send('code throws', {
    method: 'POST',
    path: '/accounts/claude/boom/login/code',
    body: { code: 'x' },
  });

  // DELETE /accounts/:agent/:id
  await send('remove unknown agent', { method: 'DELETE', path: '/accounts/nope/x' });
  await send('remove default', { method: 'DELETE', path: '/accounts/claude/default' });
  await send('remove missing', { method: 'DELETE', path: '/accounts/claude/a%20b' });
  await send('remove in use', { method: 'DELETE', path: '/accounts/claude/work' });
  await send('remove default-named', { method: 'DELETE', path: '/accounts/claude/idle' });
  volumeAnswer = { removed: false, error: 'volume is in use' };
  await send('remove volume busy', { method: 'DELETE', path: '/accounts/claude/team' });
  await send('list after removes', { method: 'GET', path: '/accounts' });

  // A store that cannot be read.
  writeFileSync(STORE.path, '{not json');
  await send('list corrupt store', { method: 'GET', path: '/accounts' });
  await send('add corrupt store', {
    method: 'POST',
    path: '/accounts',
    body: { agent: 'claude', id: 'z', kind: 'api-key', token: API_KEY },
  });
  await send('remove corrupt store', { method: 'DELETE', path: '/accounts/claude/broken' });

  // A config that cannot be read.
  writeFileSync(join(HOME, '.agentbox', 'config.yaml'), 'claude: [unclosed\n');
  await send('list bad config', { method: 'GET', path: '/accounts' });
  await send('defaults bad config', { method: 'GET', path: '/accounts/default' });
  await send('set default bad config', {
    method: 'PUT',
    path: '/accounts/default',
    body: { agent: 'claude', account: 'default' },
  });
  await send('policy bad config', { method: 'GET', path: '/accounts/policy' });
  await send('set policy bad config', {
    method: 'PUT',
    path: '/accounts/policy',
    body: { onLimit: 'ask' },
  });
  return out;
}

describe('/api/v1/accounts golden responses', () => {
  afterEach(() => {
    globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  });

  it('answer exactly what the recorded fixture says', async () => {
    const got = await scenario();
    if (process.env.UPDATE_GOLDEN === '1') {
      writeFileSync(FIXTURE, JSON.stringify(got, null, 2) + '\n');
    }
    const want = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Recorded[];
    expect(got).toEqual(want);
    // Key order too: clients compare raw bodies, and zod emits keys in schema order.
    expect(JSON.stringify(got)).toBe(JSON.stringify(want));
  });
});
