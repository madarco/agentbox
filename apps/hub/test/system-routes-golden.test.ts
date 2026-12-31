// Golden responses of the system domain's /api/v1 routes (system, health,
// agents, open-targets, prune, providers, hosts, custody, settings/git-*):
// status, body and error envelope for every success and error path, plus the
// arguments each call handed the backend. Recorded from the hand-written routes
// before they moved onto the oRPC contract; the fixture is the proof the move
// changed nothing on the wire. Regenerate it only on a deliberate change
// (`UPDATE_GOLDEN=1 pnpm vitest run test/system-routes-golden.test.ts`).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HubBackend } from '../lib/boxes/backend-types';
import { dispatchSystem } from './_system-dispatch';

// lib/boxes/source.ts (the providers route's read path) marks itself server-only.
vi.mock('server-only', () => ({}));

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'system-routes.golden.json',
);

interface Call {
  method: string;
  path: string;
  actor?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

interface Recorded {
  call: string;
  status: number;
  body: unknown;
  /** What the backend was asked, in order, while serving this call. */
  backend?: unknown[];
}

// Provider rows in the order the in-process backend builds them (listProviders,
// then the freshness keys, then a control box's origin, then `default`), with
// descriptor objects whose own key order differs row to row.
const PROVIDER_ROWS = [
  {
    id: 'docker',
    label: 'Docker',
    configured: true,
    hasCredentials: true,
    kind: 'local',
    credentials: { envKeys: [], fields: [] },
    bake: { required: false, approxMinutes: '2', createProgressSteps: 20 },
    capabilities: { checkpoints: true, ssh: true, pauseSemantics: 'freeze', hubRoutable: true },
    baseStatus: 'fresh',
  },
  {
    id: 'hetzner',
    label: 'Hetzner',
    configured: false,
    hasCredentials: false,
    reason: 'Not set up — add credentials, then bake the base image.',
    kind: 'cloud',
    credentials: {
      envKeys: ['HCLOUD_TOKEN'],
      fields: [{ key: 'token', label: 'API token', hint: 'console', secret: true }],
    },
    bake: { required: true, approxMinutes: '6', bakeProgressSteps: 40 },
    capabilities: { pauseSemantics: 'stop', checkpoints: true },
    sizes: [{ label: 'cx23', key: 'cx23' }],
    sizeHint: 'cx43',
    regions: [{ key: 'nbg1', label: 'Nuremberg', sizes: [{ key: 'cx23', label: 'cx23' }] }],
    regionHint: 'hel1',
    baseStatus: 'stale',
    baseStaleReason: 'build context changed',
    bakeDiff: {
      hasManifest: true,
      changed: [{ rel: 'Dockerfile', from: 'a', to: 'b' }],
      added: [],
      removed: ['old.sh'],
    },
    extraFromAFutureHub: { kept: true },
  },
  {
    id: 'vercel',
    label: 'Vercel',
    configured: true,
    jobId: 'job-v',
    kind: 'cloud',
    sizeAppliesAt: 'bake',
    origin: 'hub',
    hubUrl: 'https://control.example',
    baseStatus: 'unknown',
  },
];

function makeBackend(log: unknown[]): HubBackend {
  const call = (name: string, ...args: unknown[]) => log.push({ [name]: args });
  let throwNext = false;
  const maybeThrow = () => {
    if (throwNext) {
      throwNext = false;
      throw new Error('backend exploded');
    }
  };
  const fake = {
    armThrow: () => {
      throwNext = true;
    },
    getData: async (opts?: unknown) => {
      call('getData', opts);
      return {
        user: { login: 'u', name: 'u' },
        projects: [],
        workspaces: [],
        boxes: [],
        approvals: [],
        providers: PROVIDER_ROWS.slice(0, 2),
        controlPlane: null,
      };
    },
    providers: async () => {
      call('providers');
      return PROVIDER_ROWS.slice(0, 2);
    },
    providersWithFreshness: async (opts?: unknown) => {
      call('providersWithFreshness', opts);
      maybeThrow();
      return PROVIDER_ROWS.map((p) => ({ ...p }));
    },
    listRemoteDockerHosts: async () => {
      call('listRemoteDockerHosts');
      return [
        {
          alias: 'studio',
          ssh: 'me@studio:2222',
          baked: true,
          bakedImageRef: 'agentbox/box:abc',
          default: true,
          managedKey: true,
        },
        { alias: 'spare', ssh: 'spare', baked: false, default: false },
      ];
    },
    addRemoteDockerHost: async (alias: string, ssh: string, opts: unknown) => {
      call('addRemoteDockerHost', alias, ssh, opts);
      if (alias === 'dup') return { ok: false, error: 'host alias "dup" already exists' };
      if (alias === 'down') return { ok: false, error: 'down: remote engine unusable' };
      return { ok: true };
    },
    removeRemoteDockerHost: async (alias: string) => {
      call('removeRemoteDockerHost', alias);
      if (alias === 'spare') return { ok: false, error: 'config is locked' };
      return { ok: true, boxesAffected: ['box-1', 'box-2'] };
    },
    bakeRemoteDockerHost: async (alias: string) => {
      call('bakeRemoteDockerHost', alias);
      if (alias === 'ghost') return { ok: false, error: 'no such host alias ghost' };
      if (alias === 'spare') return { ok: false, error: 'docker daemon is down' };
      return { ok: true, jobId: 'bake-job-1' };
    },
    setProviderCredentials: async (id: string, fields: unknown) => {
      call('setProviderCredentials', id, fields);
      if ((fields as Record<string, string>).token === 'rejected') {
        return { ok: false, error: 'hetzner rejected the token' };
      }
      return { ok: true };
    },
    checkProviderSize: async (id: string, size: string, where: unknown) => {
      call('checkProviderSize', id, size, where);
      const w = where as { location?: string };
      return {
        rebakeRequired: size === 'big',
        ...(size === 'big' ? { reason: 'fixed at bake time' } : {}),
        ...(w.location ? { offered: false, offeredReason: 'not offered there' } : {}),
      };
    },
    prepareProvider: async (id: string, opts: unknown) => {
      call('prepareProvider', id, opts);
      if (id === 'daytona') return { ok: false, error: 'missing credentials for daytona' };
      if (id === 'my-plugin') return { ok: false, error: 'provider my-plugin not found' };
      return { ok: true, jobId: `prep-${id}` };
    },
    openTargets: async () => {
      call('openTargets');
      return {
        supported: true,
        targets: {
          vscode: { available: true },
          codex: { available: false, providers: ['hetzner'] },
        },
      };
    },
    pruneFleet: async (opts: { provider?: string; dryRun?: boolean }) => {
      call('pruneFleet', opts);
      if (opts.provider === 'busy') return { kind: 'error', error: 'a prune is already running' };
      if (opts.provider === 'hetzner') {
        return {
          kind: 'cloud',
          provider: 'hetzner',
          dryRun: opts.dryRun === true,
          orphans: [{ sandboxId: 's1', name: 'n', state: 'running', createdAt: '2026-01-01' }],
          deleted: 0,
          failed: 0,
          reaped: 0,
        };
      }
      return {
        kind: 'general',
        result: { removedRecords: ['r1'], removedVolumes: [], dryRun: opts.dryRun === true },
        projectConfigs: [],
      };
    },
    getHubGitIdentity: async () => {
      call('getHubGitIdentity');
      return { identity: { name: 'Ada', email: 'ada@example.com' } };
    },
    setHubGitIdentity: async (input: unknown) => {
      call('setHubGitIdentity', input);
      maybeThrow();
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, code: 'invalid_request', error: 'body must be a JSON object' };
      }
      return {
        ok: true,
        value: { identity: { name: 'Ada', email: 'ada@example.com' }, unchanged: true },
      };
    },
    getGitAccess: async () => {
      call('getGitAccess');
      maybeThrow();
      return { mode: 'gh', host: 'github.com', login: 'ada', tokenPresent: true };
    },
    listGitAccounts: async () => {
      call('listGitAccounts');
      maybeThrow();
      return {
        available: true,
        accounts: [
          {
            host: 'github.com',
            login: 'ada',
            owners: ['acme'],
            source: 'token',
            addedAt: '2026-01-02T03:04:05.000Z',
            lastCheck: { at: '2026-01-02T03:04:05.000Z', ok: true, login: 'ada' },
          },
        ],
      };
    },
    addGitAccount: async (input: unknown) => {
      call('addGitAccount', input);
      maybeThrow();
      if ((input as { replace?: unknown }).replace === 'conflict') {
        return { ok: false, code: 'conflict', error: 'owner acme is held by bob' };
      }
      return {
        ok: true,
        value: {
          account: {
            host: 'github.com',
            login: 'ada',
            owners: ['acme'],
            source: 'token',
            addedAt: 'x',
          },
          check: {
            host: 'github.com',
            login: 'ada',
            scopes: ['repo'],
            overbroad: [],
            access: [],
            warnings: [],
          },
          warnings: [],
          moved: [],
        },
      };
    },
    checkGitAccountToken: async (input: unknown) => {
      call('checkGitAccountToken', input);
      maybeThrow();
      if (!(input as { token?: unknown }).token) {
        return { ok: false, code: 'invalid_request', error: 'token is required' };
      }
      return {
        ok: true,
        value: {
          host: 'github.com',
          login: 'ada',
          scopes: ['repo', 'admin:org'],
          overbroad: ['admin:org'],
          access: [{ repo: 'acme/web', ok: true, status: 200 }],
          warnings: ['broad'],
        },
      };
    },
    startGitAccountLogin: async (input: unknown) => {
      call('startGitAccountLogin', input);
      maybeThrow();
      return {
        ok: true,
        value: {
          session: 'sess-1',
          host: 'github.com',
          owners: ['acme'],
          state: 'waiting',
          userCode: 'ABCD-1234',
          url: 'https://github.com/login/device',
          startedAt: '2026-01-02T03:04:05.000Z',
          updatedAt: '2026-01-02T03:04:05.000Z',
          expiresAt: '2026-01-02T03:19:05.000Z',
        },
      };
    },
    getGitAccountLogin: async (session: string) => {
      call('getGitAccountLogin', session);
      maybeThrow();
      if (session !== 'sess-1')
        return { ok: false, code: 'not_found', error: `no sign-in ${session}` };
      return {
        ok: true,
        value: {
          session,
          host: 'github.com',
          owners: ['acme'],
          state: 'error',
          error: 'gh exited',
          startedAt: 'a',
          updatedAt: 'b',
          expiresAt: 'c',
        },
      };
    },
    cancelGitAccountLogin: async (session: string) => {
      call('cancelGitAccountLogin', session);
      maybeThrow();
      if (session !== 'sess-1')
        return { ok: false, code: 'not_found', error: `no sign-in ${session}` };
      return {
        ok: true,
        value: {
          session,
          host: 'h',
          owners: [],
          state: 'cancelled',
          startedAt: 'a',
          updatedAt: 'b',
          expiresAt: 'c',
        },
      };
    },
    removeGitAccount: async (host: string, login: string, owner?: string) => {
      call('removeGitAccount', host, login, owner);
      maybeThrow();
      if (login === 'ghost') return { ok: false, code: 'not_found', error: `no account ${login}` };
      return {
        ok: true,
        value: { host, login, owners: owner ? [] : ['acme'], accountRemoved: !owner },
      };
    },
  };
  return fake as unknown as HubBackend;
}

const SYSTEM_SEAM: NonNullable<typeof globalThis.__AGENTBOX_HUB_SYSTEM> = {
  preparedBase: (p) =>
    p === 'docker'
      ? { fingerprint: 'abcdef012345', cliVersion: '0.34.0', bakedAt: '2026-01-01T00:00:00Z' }
      : p === 'hetzner'
        ? { fingerprint: '999999999999', imageRef: 'snap-1' }
        : null,
  deployRecord: () => ({
    source: { kind: 'package', spec: '@madarco/agentbox@0.34.0' },
    provider: 'hetzner',
    url: 'https://control.example',
    tunnel: 'cloudflare',
    autostart: true,
    port: 8787,
    bind: '0.0.0.0',
  }),
  hostCarried: () => [
    {
      agent: 'claude',
      label: 'Claude',
      hostPath: '/home/u/.claude/skills',
      kind: 'skills',
      skills: ['a'],
    },
    { agent: 'git', label: 'Git', hostPath: '/home/u/.gitconfig', kind: 'identity' },
  ],
  agents: () => [
    { id: 'claude', label: 'Claude', installed: true, surface: 'tui' },
    { id: 'openclaw', label: 'OpenClaw', installed: false, surface: 'service' },
  ],
  boxImage: () => ({ registry: 'ghcr.io/x', pullTag: 'sha-1', stampedFingerprint: 'f' }),
};

const CUSTODY: NonNullable<typeof globalThis.__AGENTBOX_HUB_CUSTODY> = {
  list: async (prefix?: string) => {
    if (prefix === 'boxes/broken') throw new Error('custody disk unreadable');
    if (prefix === 'boxes/weird') throw 'not an error';
    return [
      {
        path: `${prefix ?? 'agents'}/claude/.credentials.json`,
        size: 10,
        sha256: 'ab',
        mode: 384,
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ];
  },
  get: async () => null,
  put: async () => {
    throw new Error('unused');
  },
  delete: async () => false,
  putStream: async () => {
    throw new Error('unused');
  },
  getStream: async () => null,
};

async function scenario(): Promise<Recorded[]> {
  const out: Recorded[] = [];
  const log: unknown[] = [];
  const send = async (label: string, c: Call): Promise<void> => {
    const headers = new Headers(c.headers);
    headers.set('x-agentbox-actor', c.actor ?? 'session');
    let body: string | undefined;
    if (c.rawBody !== undefined) body = c.rawBody;
    else if (c.body !== undefined) body = JSON.stringify(c.body);
    if (body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    const req = new Request(`http://hub.test/api/v1${c.path}`, {
      method: c.method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    log.length = 0;
    const res = await dispatchSystem(req);
    const text = await res.text();
    out.push({
      call: `${label}: ${c.method} ${c.path}`,
      status: res.status,
      // The raw text, so key order is part of the record.
      body: text,
      ...(log.length > 0 ? { backend: [...log] } : {}),
    });
  };

  // ── nothing wired: no backend, no system seam, no custody ──
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  globalThis.__AGENTBOX_HUB_SYSTEM = undefined;
  globalThis.__AGENTBOX_HUB_CUSTODY = undefined;
  await send('bare health', { method: 'GET', path: '/health' });
  await send('bare system', { method: 'GET', path: '/system' });
  await send('bare agents', { method: 'GET', path: '/agents' });
  await send('bare open-targets', { method: 'GET', path: '/open-targets' });
  await send('bare providers', { method: 'GET', path: '/providers' });
  await send('bare providers freshness', { method: 'GET', path: '/providers?freshness=1' });
  await send('bare custody', { method: 'GET', path: '/custody?prefix=../etc' });
  await send('bare prune', { method: 'POST', path: '/prune', rawBody: '{nope' });
  await send('bare hosts', { method: 'GET', path: '/hosts' });
  await send('bare hosts post', { method: 'POST', path: '/hosts', rawBody: '{nope' });
  await send('bare host delete', { method: 'DELETE', path: '/hosts/studio' });
  await send('bare host bake', { method: 'POST', path: '/hosts/studio/bake' });
  await send('bare credentials bad id', {
    method: 'POST',
    path: '/providers/Bad_Id/credentials',
    rawBody: '{nope',
  });
  await send('bare credentials', {
    method: 'POST',
    path: '/providers/hetzner/credentials',
    rawBody: '{nope',
  });
  await send('bare size-check bad id', {
    method: 'POST',
    path: '/providers/9x/size-check',
    body: {},
  });
  await send('bare size-check', {
    method: 'POST',
    path: '/providers/hetzner/size-check',
    body: {},
  });
  await send('bare prepare bad id', { method: 'POST', path: '/providers/UPPER/prepare' });
  await send('bare prepare', { method: 'POST', path: '/providers/hetzner/prepare', body: [1] });
  await send('bare git-identity', { method: 'GET', path: '/settings/git-identity' });
  await send('bare git-identity put', {
    method: 'PUT',
    path: '/settings/git-identity',
    rawBody: '{',
  });
  await send('bare git-access', { method: 'GET', path: '/settings/git-access' });
  await send('bare git-accounts', { method: 'GET', path: '/settings/git-accounts' });
  await send('bare git-accounts post', {
    method: 'POST',
    path: '/settings/git-accounts',
    body: {},
  });
  await send('bare git-accounts check', {
    method: 'POST',
    path: '/settings/git-accounts/check',
    body: {},
  });
  await send('bare git-accounts login', {
    method: 'POST',
    path: '/settings/git-accounts/login',
    body: {},
  });
  await send('bare git-accounts login get', {
    method: 'GET',
    path: '/settings/git-accounts/login/s',
  });
  await send('bare git-accounts login delete', {
    method: 'DELETE',
    path: '/settings/git-accounts/login/s',
  });
  await send('bare git-account delete', {
    method: 'DELETE',
    path: '/settings/git-accounts/github.com/ada',
  });

  // ── wired ──
  process.env.AGENTBOX_CLI_VERSION = '0.34.0';
  process.env.AGENTBOX_CLI_COMMIT = 'abc1234';
  const backend = makeBackend(log);
  globalThis.__AGENTBOX_HUB_BACKEND = backend;
  globalThis.__AGENTBOX_HUB_SYSTEM = SYSTEM_SEAM;
  globalThis.__AGENTBOX_HUB_CUSTODY = CUSTODY;
  const armThrow = () => (backend as unknown as { armThrow(): void }).armThrow();

  await send('health', { method: 'GET', path: '/health', actor: 'open' });
  await send('health ignores a body', { method: 'GET', path: '/health?x=1' });
  await send('system', { method: 'GET', path: '/system' });
  armThrow();
  await send('system freshness throws', { method: 'GET', path: '/system' });
  await send('agents', { method: 'GET', path: '/agents' });
  await send('open-targets', { method: 'GET', path: '/open-targets' });

  // /providers
  await send('providers', { method: 'GET', path: '/providers' });
  await send('providers freshness', { method: 'GET', path: '/providers?freshness=1' });
  await send('providers hosts expand', { method: 'GET', path: '/providers?hosts=expand' });
  await send('providers both', { method: 'GET', path: '/providers?freshness=1&hosts=expand' });
  await send('providers freshness other value', {
    method: 'GET',
    path: '/providers?freshness=yes',
  });

  // /providers/{id}/credentials
  await send('credentials bad id', {
    method: 'POST',
    path: '/providers/no%20way/credentials',
    body: { a: 'b' },
  });
  await send('credentials no body', { method: 'POST', path: '/providers/hetzner/credentials' });
  await send('credentials bad json', {
    method: 'POST',
    path: '/providers/hetzner/credentials',
    rawBody: '{',
  });
  await send('credentials null', {
    method: 'POST',
    path: '/providers/hetzner/credentials',
    body: null,
  });
  await send('credentials array', {
    method: 'POST',
    path: '/providers/hetzner/credentials',
    body: ['x'],
  });
  await send('credentials empty', {
    method: 'POST',
    path: '/providers/hetzner/credentials',
    body: {},
  });
  await send('credentials non-string', {
    method: 'POST',
    path: '/providers/hetzner/credentials',
    body: { token: 'ok', teamId: 7, other: false },
  });
  await send('credentials rejected', {
    method: 'POST',
    path: '/providers/hetzner/credentials',
    body: { token: 'rejected' },
  });
  await send('credentials ok', {
    method: 'POST',
    path: '/providers/vercel/credentials',
    body: { token: 't', teamId: 'team', id: 'field-named-id' },
  });
  await send('credentials plugin', {
    method: 'POST',
    path: '/providers/my-plugin/credentials',
    rawBody: JSON.stringify({ apiKey: 'k' }),
    headers: { 'content-type': 'text/plain' },
  });

  // /providers/{id}/size-check
  await send('size-check no body', { method: 'POST', path: '/providers/hetzner/size-check' });
  await send('size-check bad json', {
    method: 'POST',
    path: '/providers/hetzner/size-check',
    rawBody: 'x',
  });
  await send('size-check array', {
    method: 'POST',
    path: '/providers/hetzner/size-check',
    body: [],
  });
  await send('size-check empty', {
    method: 'POST',
    path: '/providers/hetzner/size-check',
    body: {},
  });
  await send('size-check blank location', {
    method: 'POST',
    path: '/providers/hetzner/size-check',
    body: { location: '  ' },
  });
  await send('size-check numeric size', {
    method: 'POST',
    path: '/providers/hetzner/size-check',
    body: { size: 4, location: 5 },
  });
  await send('size-check null agent', {
    method: 'POST',
    path: '/providers/hetzner/size-check',
    body: { size: 'cx23', agent: null },
  });
  await send('size-check bad projectId', {
    method: 'POST',
    path: '/providers/hetzner/size-check',
    body: { size: 'cx23', projectId: ['p'] },
  });
  await send('size-check size', {
    method: 'POST',
    path: '/providers/daytona/size-check',
    body: { size: 'big' },
  });
  await send('size-check empty size', {
    method: 'POST',
    path: '/providers/daytona/size-check',
    body: { size: '' },
  });
  await send('size-check location', {
    method: 'POST',
    path: '/providers/hetzner/size-check',
    body: { location: ' ash ', agent: ' claude ', projectId: ' p1 ', extra: 1 },
  });
  await send('size-check blank agent', {
    method: 'POST',
    path: '/providers/hetzner/size-check',
    body: { size: 'cx23', location: 'nbg1', agent: ' ', projectId: '' },
  });

  // /providers/{id}/prepare
  await send('prepare no body', { method: 'POST', path: '/providers/hetzner/prepare' });
  await send('prepare bad json', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    rawBody: '{x',
  });
  await send('prepare null', { method: 'POST', path: '/providers/hetzner/prepare', body: null });
  await send('prepare array', { method: 'POST', path: '/providers/hetzner/prepare', body: [] });
  await send('prepare string', { method: 'POST', path: '/providers/hetzner/prepare', body: 'x' });
  await send('prepare force string', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { force: 'yes' },
  });
  await send('prepare settings bad', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { agentSettings: { claude: { install: 3 } } },
  });
  await send('prepare settings not object', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { agentSettings: ['x'] },
  });
  await send('prepare settings block array', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { agentSettings: { claude: [] } },
  });
  await send('prepare agents not array', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { agents: 'claude' },
  });
  await send('prepare agents numeric', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { agents: [1] },
  });
  await send('prepare agents unknown', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { agents: ['claude', 'openclaw'] },
  });
  await send('prepare build string', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { build: 1 },
  });
  await send('prepare size numeric', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { size: 4 },
  });
  await send('prepare location numeric', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { location: 4 },
  });
  await send('prepare name numeric', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { name: 4 },
  });
  await send('prepare two errors', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { name: 4, force: 'x' },
  });
  await send('prepare full', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: {
      name: 'n',
      force: true,
      agentSettings: { claude: { install: 'npm', tui: true } },
      agents: ['codex', 'claude'],
      build: false,
      size: 'cx43',
      location: 'hel1',
      extra: 'ignored',
    },
  });
  await send('prepare empty lists', {
    method: 'POST',
    path: '/providers/hetzner/prepare',
    body: { agents: [], agentSettings: {} },
  });
  await send('prepare precheck', { method: 'POST', path: '/providers/daytona/prepare', body: {} });
  await send('prepare not found', {
    method: 'POST',
    path: '/providers/my-plugin/prepare',
    body: {},
  });

  // /prune
  await send('prune no body', { method: 'POST', path: '/prune' });
  await send('prune bad json', { method: 'POST', path: '/prune', rawBody: '{x' });
  await send('prune null', { method: 'POST', path: '/prune', body: null });
  await send('prune array', { method: 'POST', path: '/prune', body: [] });
  await send('prune bad all', { method: 'POST', path: '/prune', body: { all: 'yes' } });
  await send('prune bad dryRun', { method: 'POST', path: '/prune', body: { dryRun: 1 } });
  await send('prune bad provider', { method: 'POST', path: '/prune', body: { provider: 3 } });
  await send('prune docker', {
    method: 'POST',
    path: '/prune',
    body: { all: true, dryRun: false },
  });
  await send('prune cloud', {
    method: 'POST',
    path: '/prune',
    body: { provider: 'hetzner', dryRun: true },
  });
  await send('prune error', { method: 'POST', path: '/prune', body: { provider: 'busy' } });

  // /hosts
  await send('hosts list', { method: 'GET', path: '/hosts' });
  await send('hosts post no body', { method: 'POST', path: '/hosts' });
  await send('hosts post bad json', { method: 'POST', path: '/hosts', rawBody: '{' });
  await send('hosts post null', { method: 'POST', path: '/hosts', body: null });
  await send('hosts post array', { method: 'POST', path: '/hosts', body: [] });
  await send('hosts post empty', { method: 'POST', path: '/hosts', body: {} });
  await send('hosts post bad alias', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'me@x', ssh: 'x' },
  });
  await send('hosts post numeric alias', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 3, ssh: 'x' },
  });
  await send('hosts post no ssh', { method: 'POST', path: '/hosts', body: { alias: 'a' } });
  await send('hosts post blank ssh', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'a', ssh: '  ' },
  });
  await send('hosts post bad default', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'a', ssh: 'x', default: 'yes' },
  });
  await send('hosts post connection not object', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'a', ssh: 'x', connection: 'h' },
  });
  await send('hosts post connection null', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'a', ssh: 'x', connection: null },
  });
  await send('hosts post connection no host', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'a', ssh: 'x', connection: { user: 'u' } },
  });
  await send('hosts post connection alias host', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'a', ssh: 'x', connection: { host: 'u@h' } },
  });
  await send('hosts post connection blank user', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'a', ssh: 'x', connection: { host: 'h', user: ' ' } },
  });
  await send('hosts post connection bad port', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'a', ssh: 'x', connection: { host: 'h', port: 70000 } },
  });
  await send('hosts post connection float port', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'a', ssh: 'x', connection: { host: 'h', port: 22.5 } },
  });
  await send('hosts post identity not pem', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'a', ssh: 'x', identity: 'hello' },
  });
  await send('hosts post identity too big', {
    method: 'POST',
    path: '/hosts',
    body: {
      alias: 'a',
      ssh: 'x',
      connection: { host: 'h' },
      identity: `-----BEGIN OPENSSH PRIVATE KEY-----\n${'A'.repeat(17_000)}`,
    },
  });
  await send('hosts post identity no connection', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'a', ssh: 'x', identity: '-----BEGIN OPENSSH PRIVATE KEY-----' },
  });
  await send('hosts post duplicate', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'dup', ssh: 'x' },
  });
  await send('hosts post unreachable', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'down', ssh: 'x' },
  });
  await send('hosts post ok', {
    method: 'POST',
    path: '/hosts',
    body: { alias: 'studio2', ssh: '  me@studio  ', default: true },
  });
  await send('hosts post shared', {
    method: 'POST',
    path: '/hosts',
    body: {
      identity: '-----BEGIN OPENSSH PRIVATE KEY-----\nk\n-----END OPENSSH PRIVATE KEY-----\n',
      connection: { port: 2222, user: ' me ', host: ' studio.lan ' },
      ssh: 'studio',
      alias: 'shared.1',
    },
  });

  // /hosts/{alias}
  await send('host delete unknown', { method: 'DELETE', path: '/hosts/nope' });
  await send('host delete refused', { method: 'DELETE', path: '/hosts/spare' });
  await send('host delete ok', { method: 'DELETE', path: '/hosts/studio' });
  await send('host bake unknown', { method: 'POST', path: '/hosts/ghost/bake' });
  await send('host bake conflict', { method: 'POST', path: '/hosts/spare/bake' });
  await send('host bake ok', {
    method: 'POST',
    path: '/hosts/studio/bake',
    body: { ignored: true },
  });

  // /custody
  await send('custody', { method: 'GET', path: '/custody' });
  await send('custody empty prefix', { method: 'GET', path: '/custody?prefix=' });
  await send('custody prefix', { method: 'GET', path: '/custody?prefix=boxes/box-abc' });
  await send('custody bad prefix', { method: 'GET', path: '/custody?prefix=../etc' });
  await send('custody unknown scope', { method: 'GET', path: '/custody?prefix=secrets' });
  await send('custody list throws', { method: 'GET', path: '/custody?prefix=boxes/broken' });
  await send('custody list throws non-error', {
    method: 'GET',
    path: '/custody?prefix=boxes/weird',
  });

  // /settings/git-identity
  await send('git-identity', { method: 'GET', path: '/settings/git-identity' });
  await send('git-identity put no body', { method: 'PUT', path: '/settings/git-identity' });
  await send('git-identity put bad json', {
    method: 'PUT',
    path: '/settings/git-identity',
    rawBody: 'nope',
  });
  await send('git-identity put null', {
    method: 'PUT',
    path: '/settings/git-identity',
    body: null,
  });
  await send('git-identity put array', {
    method: 'PUT',
    path: '/settings/git-identity',
    body: [1],
  });
  await send('git-identity put ok', {
    method: 'PUT',
    path: '/settings/git-identity',
    body: { ifUnset: true, identity: { email: 'ada@example.com', name: 'Ada' } },
  });
  armThrow();
  await send('git-identity put throws', {
    method: 'PUT',
    path: '/settings/git-identity',
    body: {},
  });

  // /settings/git-access
  await send('git-access', { method: 'GET', path: '/settings/git-access' });
  armThrow();
  await send('git-access throws', { method: 'GET', path: '/settings/git-access' });

  // /settings/git-accounts
  await send('git-accounts', { method: 'GET', path: '/settings/git-accounts' });
  armThrow();
  await send('git-accounts throws', { method: 'GET', path: '/settings/git-accounts' });
  await send('git-accounts post no body', { method: 'POST', path: '/settings/git-accounts' });
  await send('git-accounts post bad json', {
    method: 'POST',
    path: '/settings/git-accounts',
    rawBody: '{',
  });
  await send('git-accounts post conflict', {
    method: 'POST',
    path: '/settings/git-accounts',
    body: { owners: ['acme'], token: 't', replace: 'conflict' },
  });
  await send('git-accounts post ok', {
    method: 'POST',
    path: '/settings/git-accounts',
    body: { token: 't', owners: ['acme'], host: 'github.com', source: 'token' },
  });
  armThrow();
  await send('git-accounts post throws', {
    method: 'POST',
    path: '/settings/git-accounts',
    body: {},
  });

  // /settings/git-accounts/check
  await send('git-accounts check bad json', {
    method: 'POST',
    path: '/settings/git-accounts/check',
    rawBody: '[',
  });
  await send('git-accounts check no token', {
    method: 'POST',
    path: '/settings/git-accounts/check',
    body: {},
  });
  await send('git-accounts check ok', {
    method: 'POST',
    path: '/settings/git-accounts/check',
    body: { token: 't', owners: ['acme'] },
  });
  armThrow();
  await send('git-accounts check throws', {
    method: 'POST',
    path: '/settings/git-accounts/check',
    body: {},
  });

  // /settings/git-accounts/login
  await send('git-accounts login bad json', {
    method: 'POST',
    path: '/settings/git-accounts/login',
    rawBody: '{',
  });
  await send('git-accounts login ok', {
    method: 'POST',
    path: '/settings/git-accounts/login',
    body: { owners: ['acme'] },
  });
  armThrow();
  await send('git-accounts login throws', {
    method: 'POST',
    path: '/settings/git-accounts/login',
    body: null,
  });
  await send('git-accounts login get', {
    method: 'GET',
    path: '/settings/git-accounts/login/sess-1',
  });
  await send('git-accounts login get unknown', {
    method: 'GET',
    path: '/settings/git-accounts/login/other',
  });
  armThrow();
  await send('git-accounts login get throws', {
    method: 'GET',
    path: '/settings/git-accounts/login/sess-1',
  });
  await send('git-accounts login cancel', {
    method: 'DELETE',
    path: '/settings/git-accounts/login/sess-1',
  });
  await send('git-accounts login cancel unknown', {
    method: 'DELETE',
    path: '/settings/git-accounts/login/a%20b',
  });
  armThrow();
  await send('git-accounts login cancel throws', {
    method: 'DELETE',
    path: '/settings/git-accounts/login/sess-1',
  });

  // /settings/git-accounts/{host}/{login}
  await send('git-account delete', {
    method: 'DELETE',
    path: '/settings/git-accounts/github.com/ada',
  });
  await send('git-account delete owner', {
    method: 'DELETE',
    path: '/settings/git-accounts/github.com/ada?owner=acme',
  });
  await send('git-account delete empty owner', {
    method: 'DELETE',
    path: '/settings/git-accounts/github.com/ada?owner=',
  });
  await send('git-account delete encoded', {
    method: 'DELETE',
    path: '/settings/git-accounts/ghe.example%3A8443/a%2Bb?owner=x%20y',
  });
  await send('git-account delete unknown', {
    method: 'DELETE',
    path: '/settings/git-accounts/github.com/ghost',
  });
  armThrow();
  await send('git-account delete throws', {
    method: 'DELETE',
    path: '/settings/git-accounts/github.com/ada',
  });

  return out;
}

describe('/api/v1 system domain golden responses', () => {
  let home: string;
  const saved = { ...process.env };
  beforeAll(() => {
    // markDefaultProvider reads ~/.agentbox/config.yaml: give it a known one.
    home = mkdtempSync(join(tmpdir(), 'system-golden-'));
    mkdirSync(join(home, '.agentbox'), { recursive: true });
    writeFileSync(join(home, '.agentbox', 'config.yaml'), 'box:\n  provider: hetzner\n');
    process.env.HOME = home;
    delete process.env.AGENTBOX_HUB_PROFILE;
    delete process.env.AGENTBOX_CLI_VERSION;
    delete process.env.AGENTBOX_CLI_COMMIT;
  });
  afterAll(() => {
    globalThis.__AGENTBOX_HUB_BACKEND = undefined;
    globalThis.__AGENTBOX_HUB_SYSTEM = undefined;
    globalThis.__AGENTBOX_HUB_CUSTODY = undefined;
    process.env = saved;
    rmSync(home, { recursive: true, force: true });
  });

  it('answer exactly what the recorded fixture says', async () => {
    // Through JSON, as the fixture is: an `undefined` the backend got reads as null or absent.
    const got = JSON.parse(JSON.stringify(await scenario())) as Recorded[];
    if (process.env.UPDATE_GOLDEN === '1') {
      writeFileSync(FIXTURE, JSON.stringify(got, null, 2) + '\n');
    }
    const want = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Recorded[];
    expect(got).toEqual(want);
  });
});
