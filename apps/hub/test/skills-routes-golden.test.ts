// Golden responses of the skills-domain /api/v1 routes (/skills, /skill-machines,
// /skill-skips, /skill-bindings, /skill-status): status, body and error
// envelope for every success and error path, recorded from the hand-written
// routes before they moved onto the oRPC contract. The fixture is compared as
// TEXT, so key order is part of the proof. Regenerate it only on a deliberate
// wire change (`UPDATE_GOLDEN=1 pnpm vitest run test/skills-routes-golden.test.ts`).
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { executePcSkillsAction, isPcSkillsMethod } from '@agentbox/relay';
import { treeHash, writeTar } from '@agentbox/sandbox-core';
import { createSkillsBackend } from '../app/(skills)/lib/skills-backend';
import { createPcSkillsBackend, type PcReach } from '../app/(skills)/lib/skills-pc';
import { createSkillProposals } from '../app/(skills)/lib/skill-proposals';
import type { HubBackend } from '../lib/boxes/backend-types';
import { memStore } from './_skills-mem-store';
import { dispatchSkills } from './_skills-dispatch';

// The real accessor reaches lib/boxes/source.ts (server-only); the routes only need the global.
vi.mock('../app/(dashboard)/api/v1/lib/backend', () => ({
  backendOrNull: () => globalThis.__AGENTBOX_HUB_BACKEND ?? null,
}));

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'skills-routes.golden.json',
);
const ADMIN = 'admin-token-for-skills-tests';
const LOOPBACK = { 'x-agentbox-peer-loopback': '1' };

const tmpRoot = mkdtempSync(join(tmpdir(), 'hub-skills-golden-'));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const md = (name: string, body = 'Do it.') =>
  `---\nname: ${name}\ndescription: ${name} skill\n---\n\n${body}\n`;

function skillFiles(name: string, body?: string) {
  return [{ path: 'SKILL.md', mode: 0o644, data: Buffer.from(md(name, body)) }];
}

function metaHeader(name: string, body?: string, extra: Record<string, unknown> = {}): string {
  const files = skillFiles(name, body);
  const meta = {
    sha256: treeHash(files),
    description: `${name} skill`,
    size: files[0]!.data.length,
    files: 1,
    source: { host: 'mac', machineId: 'mac-id', path: `/Users/m/.claude/skills/${name}` },
    ...extra,
  };
  return Buffer.from(JSON.stringify(meta)).toString('base64');
}

const tarOf = (name: string, body?: string): Buffer => writeTar(skillFiles(name, body));

interface Call {
  method: string;
  path: string;
  actor?: string;
  body?: unknown;
  rawBody?: string | Buffer;
  headers?: Record<string, string>;
  /** Serve this call as a deployed (password-profile) hub. */
  password?: true;
}

interface Recorded {
  call: string;
  status: number;
  body: unknown;
}

// Timestamps, commits and temp paths vary per run; tree hashes do not.
function normalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normalize);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalize(x)]));
  }
  if (typeof v !== 'string') return v;
  return v
    .split(tmpRoot)
    .join('<tmp>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<date>')
    .replace(/\b[0-9a-f]{40}\b/g, '<commit>');
}

function gitRepo(): string {
  const dir = join(tmpRoot, 'upstream');
  mkdirSync(join(dir, 'skills', 'from-git'), { recursive: true });
  writeFileSync(join(dir, 'skills', 'from-git', 'SKILL.md'), md('from-git'));
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.invalid',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.invalid',
      },
    });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  return `file://${dir}`;
}

async function scenario(): Promise<Recorded[]> {
  const out: Recorded[] = [];
  const send = async (label: string, c: Call): Promise<Record<string, unknown>> => {
    const headers = new Headers(c.headers);
    if (c.actor) headers.set('x-agentbox-actor', c.actor);
    // What proxy.ts stamps for the hub's one signed-in user today: its owner.
    if (c.actor === 'session') {
      headers.set('x-agentbox-organization', 'org_default');
      headers.set('x-agentbox-role', 'owner');
    }
    let body: string | Uint8Array<ArrayBuffer> | undefined;
    if (typeof c.rawBody === 'string') body = c.rawBody;
    else if (c.rawBody !== undefined) body = new Uint8Array(c.rawBody);
    else if (c.body !== undefined) body = JSON.stringify(c.body);
    if (typeof body === 'string' && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    const req = new Request(`http://hub.test/api/v1${c.path}`, {
      method: c.method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    const saved = [process.env.AGENTBOX_HUB_PROFILE, process.env.BETTER_AUTH_SECRET];
    if (c.password) {
      process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
      process.env.BETTER_AUTH_SECRET = 'secret-for-skills-tests';
    }
    const res = await dispatchSkills(req).finally(() => {
      if (!c.password) return;
      if (saved[0] === undefined) delete process.env.AGENTBOX_HUB_PROFILE;
      else process.env.AGENTBOX_HUB_PROFILE = saved[0];
      if (saved[1] === undefined) delete process.env.BETTER_AUTH_SECRET;
      else process.env.BETTER_AUTH_SECRET = saved[1];
    });
    if (res.headers.get('content-type') === 'application/gzip') {
      const bytes = Buffer.from(await res.arrayBuffer());
      out.push({
        call: `${label}: ${c.method} ${c.path}`,
        status: res.status,
        body: normalize({
          contentType: res.headers.get('content-type'),
          contentLength: res.headers.get('content-length'),
          version: res.headers.get('x-agentbox-skill-version'),
          bytes: bytes.length,
        }),
      });
      return {};
    }
    const text = await res.text();
    const parsed: unknown = text === '' ? null : JSON.parse(text);
    out.push({
      call: `${label}: ${c.method} ${c.path}`,
      status: res.status,
      body: normalize(parsed),
    });
    return (parsed ?? {}) as Record<string, unknown>;
  };

  // Nothing wired (a hub without custody or the host backend): every route
  // answers 503 before any auth or body check.
  globalThis.__AGENTBOX_HUB_CUSTODY = undefined;
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  globalThis.__AGENTBOX_HUB_SKILL_PROPOSALS = undefined;
  const none = 'unavailable';
  await send(none, { method: 'GET', path: '/skills' });
  await send(none, { method: 'POST', path: '/skills', rawBody: 'nope' });
  await send(none, { method: 'PUT', path: '/skills/a', rawBody: 'x' });
  await send(none, { method: 'PATCH', path: '/skills/a', body: {} });
  await send(none, { method: 'DELETE', path: '/skills/a' });
  await send(none, { method: 'POST', path: '/skills/a/approve', body: { version: 'zz' } });
  await send(none, { method: 'GET', path: '/skills/a/diff', actor: 'api-key' });
  await send(none, { method: 'POST', path: '/skills/a/propose', rawBody: 'x' });
  await send(none, { method: 'POST', path: '/skills/a/refresh' });
  await send(none, { method: 'GET', path: '/skills/a/skill-md', actor: 'api-key' });
  await send(none, { method: 'PUT', path: '/skills/a/skill-md', body: {} });
  await send(none, { method: 'GET', path: '/skills/a/tarball', actor: 'api-key' });
  await send(none, { method: 'GET', path: '/skill-bindings?scope=nope' });
  await send(none, { method: 'PUT', path: '/skill-bindings', rawBody: '{' });
  await send(none, { method: 'GET', path: '/skill-bindings/resolve?boxId=..' });
  await send(none, { method: 'GET', path: '/skill-machines' });
  await send(none, { method: 'GET', path: '/skill-machines/x/compare', actor: 'api-key' });
  await send(none, { method: 'POST', path: '/skill-machines/x/pull', actor: 'device:x' });
  await send(none, { method: 'POST', path: '/skill-machines/x/send', actor: 'device:x' });
  await send(none, { method: 'GET', path: '/skill-skips' });
  await send(none, { method: 'PUT', path: '/skill-skips/a' });
  await send(none, { method: 'DELETE', path: '/skill-skips/a' });
  await send(none, { method: 'GET', path: '/skill-status' });

  // Custody without the host backend: the store-only routes work, the rest 503.
  const store = memStore();
  globalThis.__AGENTBOX_HUB_CUSTODY = store as unknown as typeof globalThis.__AGENTBOX_HUB_CUSTODY;
  await send('custody only', { method: 'GET', path: '/skills' });
  await send('custody only', { method: 'GET', path: '/skill-status' });

  const home = join(tmpRoot, 'home');
  mkdirSync(join(home, '.agents', 'skills', 'pc-only'), { recursive: true });
  writeFileSync(join(home, '.agents', 'skills', 'pc-only', 'SKILL.md'), md('pc-only'));
  mkdirSync(join(home, '.claude', 'skills', 'alpha'), { recursive: true });
  writeFileSync(join(home, '.claude', 'skills', 'alpha', 'SKILL.md'), md('alpha', 'local edit'));
  const runLocal = async (method: string, params: unknown): Promise<PcReach> => {
    if (!isPcSkillsMethod(method)) throw new Error(method);
    return { kind: 'result', ...(await executePcSkillsAction(method, params, { home })) };
  };
  const log: string[] = [];
  const skillsBackend = createSkillsBackend({
    store: () => store,
    boxIds: async () => [],
    probeState: async () => 'missing',
    exec: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
    log: (m) => log.push(m),
  });
  const pcBackend = createPcSkillsBackend({
    store: () => store,
    self: () => ({ id: 'self-id', label: 'devbox' }),
    devices: () => [{ id: 'mac-id', label: 'MacBook' }],
    present: () => [],
    runSelf: runLocal,
    runDevice: (_id, _label, method, params) => runLocal(method, params),
    skillsChanged: (n) => skillsBackend.skillsChanged(n),
    agentDirs: () => [
      { id: 'claude', dirs: ['.claude/skills'] },
      { id: 'codex', dirs: ['.agents/skills'] },
    ],
  });
  globalThis.__AGENTBOX_HUB_BACKEND = { ...skillsBackend, ...pcBackend } as unknown as HubBackend;
  globalThis.__AGENTBOX_HUB_DEVICES = {
    verifyToken: (t: string) => (t === 'device-token-of-mac' ? { id: 'mac-id' } : null),
  } as unknown as typeof globalThis.__AGENTBOX_HUB_DEVICES;
  const prevEnv = {
    admin: process.env.AGENTBOX_RELAY_ADMIN_TOKEN,
    token: process.env.AGENTBOX_HUB_TOKEN,
    path: process.env.PATH,
  };
  process.env.AGENTBOX_RELAY_ADMIN_TOKEN = ADMIN;
  // A token hub: content reads need more than the API key (401 paths).
  process.env.AGENTBOX_HUB_TOKEN = 'hub-token-for-skills-tests';
  // Inside an AgentBox box `git` is a shim that refuses the hub's shallow fetch.
  if (existsSync('/usr/bin/git')) {
    const bin = join(tmpRoot, 'bin');
    mkdirSync(bin);
    symlinkSync('/usr/bin/git', join(bin, 'git'));
    process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
  }

  // PUT /skills/{name}: a PC's upload.
  await send('upload no meta', { method: 'PUT', path: '/skills/alpha', rawBody: tarOf('alpha') });
  await send('upload bad meta', {
    method: 'PUT',
    path: '/skills/alpha',
    rawBody: tarOf('alpha'),
    headers: { 'x-agentbox-skill-meta': '!!!' },
  });
  await send('upload invalid meta', {
    method: 'PUT',
    path: '/skills/alpha',
    rawBody: tarOf('alpha'),
    headers: { 'x-agentbox-skill-meta': Buffer.from('{"sha256":1}').toString('base64') },
  });
  await send('upload bad name', {
    method: 'PUT',
    path: '/skills/Bad_Name',
    rawBody: tarOf('Bad_Name'),
    headers: { 'x-agentbox-skill-meta': metaHeader('Bad_Name') },
  });
  await send('upload wrong tree', {
    method: 'PUT',
    path: '/skills/alpha',
    rawBody: tarOf('alpha', 'other'),
    headers: { 'x-agentbox-skill-meta': metaHeader('alpha') },
  });
  await send('upload ok', {
    method: 'PUT',
    path: '/skills/alpha',
    rawBody: tarOf('alpha'),
    headers: { 'x-agentbox-skill-meta': metaHeader('alpha') },
  });
  await send('upload same again', {
    method: 'PUT',
    path: '/skills/alpha',
    rawBody: tarOf('alpha'),
    headers: { 'x-agentbox-skill-meta': metaHeader('alpha') },
  });
  await send('upload beta', {
    method: 'PUT',
    path: '/skills/beta',
    rawBody: tarOf('beta'),
    headers: { 'x-agentbox-skill-meta': metaHeader('beta') },
  });

  // PATCH /skills/{name}: the policy.
  await send('policy no body', { method: 'PATCH', path: '/skills/alpha', rawBody: '{' });
  await send('policy array', { method: 'PATCH', path: '/skills/alpha', body: [1] });
  await send('policy missing', { method: 'PATCH', path: '/skills/alpha', body: { x: 1 } });
  await send('policy bad', { method: 'PATCH', path: '/skills/alpha', body: { policy: 'often' } });
  await send('policy unknown skill', {
    method: 'PATCH',
    path: '/skills/nope',
    body: { policy: 'manual' },
  });
  await send('policy manual', {
    method: 'PATCH',
    path: '/skills/alpha',
    body: { policy: 'manual' },
  });

  // A second version under `manual` waits as pending.
  await send('upload held', {
    method: 'PUT',
    path: '/skills/alpha',
    rawBody: tarOf('alpha', 'v2'),
    headers: { 'x-agentbox-skill-meta': metaHeader('alpha', 'v2') },
  });
  await send('list', { method: 'GET', path: '/skills' });
  await send('status', { method: 'GET', path: '/skill-status' });

  // GET /skills/{name}/diff
  await send('diff api key', { method: 'GET', path: '/skills/alpha/diff', actor: 'api-key' });
  await send('diff bad from', {
    method: 'GET',
    path: '/skills/alpha/diff?from=xyz',
    actor: 'session',
  });
  await send('diff unknown', { method: 'GET', path: '/skills/nope/diff', actor: 'session' });
  await send('diff ok', { method: 'GET', path: '/skills/alpha/diff', actor: 'session' });
  await send('diff admin token', {
    method: 'GET',
    path: '/skills/alpha/diff?to=0000000',
    actor: 'api-key',
    headers: { 'x-agentbox-admin-token': ADMIN },
    password: true,
  });

  // POST /skills/{name}/approve
  await send('approve bad version', {
    method: 'POST',
    path: '/skills/alpha/approve',
    body: { version: 'xyz' },
  });
  await send('approve moved', {
    method: 'POST',
    path: '/skills/alpha/approve',
    body: { version: 'abcdef0' },
  });
  await send('approve unknown', { method: 'POST', path: '/skills/nope/approve' });
  await send('approve ok', {
    method: 'POST',
    path: '/skills/alpha/approve',
    body: { version: treeHash(skillFiles('alpha', 'v2')) },
  });
  await send('approve nothing pending', {
    method: 'POST',
    path: '/skills/alpha/approve',
    body: { version: 1 },
  });

  // POST /skills/{name}/refresh
  await send('refresh upload', { method: 'POST', path: '/skills/alpha/refresh' });
  await send('refresh unknown', { method: 'POST', path: '/skills/nope/refresh', rawBody: '[' });

  // GET and PUT /skills/{name}/skill-md
  await send('md api key', { method: 'GET', path: '/skills/alpha/skill-md', actor: 'api-key' });
  await send('md bad version', {
    method: 'GET',
    path: '/skills/alpha/skill-md?version=Z',
    actor: 'session',
  });
  await send('md unknown', { method: 'GET', path: '/skills/nope/skill-md', actor: 'session' });
  const read = await send('md ok', {
    method: 'GET',
    path: '/skills/alpha/skill-md',
    actor: 'session',
  });
  await send('md loopback', {
    method: 'GET',
    path: `/skills/alpha/skill-md?version=${String(read.version).slice(0, 12)}`,
    actor: 'open',
    headers: LOOPBACK,
  });
  await send('md save no body', { method: 'PUT', path: '/skills/alpha/skill-md', rawBody: '' });
  await send('md save non-string', {
    method: 'PUT',
    path: '/skills/alpha/skill-md',
    body: { content: 1 },
  });
  await send('md save bad base', {
    method: 'PUT',
    path: '/skills/alpha/skill-md',
    body: { content: md('alpha'), base: 'abc' },
  });
  await send('md save moved', {
    method: 'PUT',
    path: '/skills/alpha/skill-md',
    body: { content: md('alpha', 'v3'), base: '0'.repeat(64) },
  });
  await send('md save wrong name', {
    method: 'PUT',
    path: '/skills/alpha/skill-md',
    body: { content: md('other', 'v3'), base: read.version },
  });
  await send('md save ok', {
    method: 'PUT',
    path: '/skills/alpha/skill-md',
    body: { content: md('alpha', 'v3'), base: read.version, allowFindings: 'yes' },
  });
  await send('md save new skill', {
    method: 'PUT',
    path: '/skills/gamma/skill-md',
    body: { content: md('gamma') },
  });
  await send('md save exists', {
    method: 'PUT',
    path: '/skills/gamma/skill-md',
    body: { content: md('gamma', 'again') },
  });

  // GET /skills/{name}/tarball
  await send('tarball api key', { method: 'GET', path: '/skills/beta/tarball', actor: 'api-key' });
  await send('tarball bad version', {
    method: 'GET',
    path: '/skills/beta/tarball?version=abc',
    actor: 'session',
  });
  await send('tarball unknown', { method: 'GET', path: '/skills/nope/tarball', actor: 'session' });
  await send('tarball ok', {
    method: 'GET',
    path: '/skills/beta/tarball',
    actor: 'device:mac-id',
    headers: { 'x-agentbox-admin-token': 'device-token-of-mac' },
    password: true,
  });
  await send('tarball wrong token', {
    method: 'GET',
    path: '/skills/beta/tarball',
    actor: 'api-key',
    headers: { 'x-agentbox-admin-token': 'wrong' },
    password: true,
  });
  await send('tarball loopback', {
    method: 'GET',
    path: '/skills/beta/tarball',
    actor: 'hub-token',
    headers: LOOPBACK,
  });

  // POST /skills: git and marketplace sources the hub fetches.
  const repo = gitRepo();
  await send('add bad json', { method: 'POST', path: '/skills', rawBody: '{nope' });
  await send('add array', { method: 'POST', path: '/skills', body: [] });
  await send('add empty', { method: 'POST', path: '/skills', body: {} });
  await send('add url not string', { method: 'POST', path: '/skills', body: { git: { url: 7 } } });
  await send('add bad policy', {
    method: 'POST',
    path: '/skills',
    body: { git: { url: repo }, policy: 'often' },
  });
  await send('add file not loopback', {
    method: 'POST',
    path: '/skills',
    body: { git: { url: repo } },
  });
  await send('add marketplace no plugin', {
    method: 'POST',
    path: '/skills',
    body: { marketplace: { url: repo } },
  });
  await send('add marketplace missing', {
    method: 'POST',
    path: '/skills',
    headers: LOOPBACK,
    body: { marketplace: { url: repo, plugin: 'p', ref: 'main' } },
  });
  await send('add dry run', {
    method: 'POST',
    path: '/skills',
    headers: LOOPBACK,
    body: { git: { url: repo, ref: 'main', path: 'skills' }, dryRun: true, skills: ['x', 1] },
  });
  await send('add ok', {
    method: 'POST',
    path: '/skills',
    headers: LOOPBACK,
    body: { git: { url: repo }, policy: 'manual', allowFindings: true },
  });
  await send('refresh git', { method: 'POST', path: '/skills/from-git/refresh', body: {} });

  // DELETE /skills/{name}
  await send('discard bad name', { method: 'DELETE', path: '/skills/Bad_Name' });
  await send('discard unknown', { method: 'DELETE', path: '/skills/nope' });
  await send('discard ok', { method: 'DELETE', path: '/skills/gamma' });

  // /skill-skips
  await send('skips empty', { method: 'GET', path: '/skill-skips' });
  await send('skip bad name', { method: 'PUT', path: '/skill-skips/Bad_Name' });
  await send('skip ok', { method: 'PUT', path: '/skill-skips/beta' });
  await send('skip again', { method: 'PUT', path: '/skill-skips/beta' });
  await send('skip pc-only', { method: 'PUT', path: '/skill-skips/zeta' });
  await send('skips', { method: 'GET', path: '/skill-skips' });
  await send('upload skipped', {
    method: 'PUT',
    path: '/skills/beta',
    rawBody: tarOf('beta'),
    headers: { 'x-agentbox-skill-meta': metaHeader('beta') },
  });
  await send('tarball skipped', { method: 'GET', path: '/skills/beta/tarball', actor: 'session' });
  await send('list with skips', { method: 'GET', path: '/skills' });
  await send('unskip', { method: 'DELETE', path: '/skill-skips/zeta' });
  await send('unskip again', { method: 'DELETE', path: '/skill-skips/zeta' });

  // /skill-bindings
  await send('bindings doc', { method: 'GET', path: '/skill-bindings' });
  await send('bindings bad scope', { method: 'GET', path: '/skill-bindings?scope=nope' });
  await send('bindings workspace no id', {
    method: 'GET',
    path: '/skill-bindings?scope=workspace',
  });
  await send('bindings put bad json', {
    method: 'PUT',
    path: '/skill-bindings?scope=global',
    rawBody: '{',
  });
  await send('bindings put empty', {
    method: 'PUT',
    path: '/skill-bindings?scope=global',
    rawBody: '',
  });
  await send('bindings put null', {
    method: 'PUT',
    path: '/skill-bindings?scope=global',
    body: null,
  });
  await send('bindings put bad scope', {
    method: 'PUT',
    path: '/skill-bindings?scope=nope',
    body: { bindings: {} },
  });
  await send('bindings put no scope', {
    method: 'PUT',
    path: '/skill-bindings',
    body: { bindings: { alpha: 'exclude' } },
  });
  await send('bindings put bad mode', {
    method: 'PUT',
    path: '/skill-bindings?scope=global',
    body: { bindings: { alpha: 'maybe' } },
  });
  await send('bindings put global', {
    method: 'PUT',
    path: '/skill-bindings?scope=global',
    body: { bindings: { alpha: 'exclude', beta: 'include' } },
  });
  await send('bindings put project', {
    method: 'PUT',
    path: '/skill-bindings?scope=project&scopeId=github.com/acme/web',
    body: { bindings: { alpha: 'include' } },
  });
  await send('bindings put clear', {
    method: 'PUT',
    path: '/skill-bindings?scope=global',
    body: { bindings: { beta: null } },
  });
  await send('bindings global', { method: 'GET', path: '/skill-bindings?scope=global' });
  await send('bindings project', {
    method: 'GET',
    path: '/skill-bindings?scope=project&scopeId=github.com/acme/web',
  });
  await send('bindings all', { method: 'GET', path: '/skill-bindings' });
  await send('resolve bad box', { method: 'GET', path: '/skill-bindings/resolve?boxId=a/b' });
  await send('resolve bad workspace', {
    method: 'GET',
    path: '/skill-bindings/resolve?workspaceId=xyz',
  });
  await send('resolve bad project', {
    method: 'GET',
    path: '/skill-bindings/resolve?projectKey=%20',
  });
  await send('resolve long repo', {
    method: 'GET',
    path: `/skill-bindings/resolve?repo=${'r'.repeat(1025)}`,
  });
  await send('resolve global', { method: 'GET', path: '/skill-bindings/resolve' });
  await send('resolve project', {
    method: 'GET',
    path: '/skill-bindings/resolve?projectKey=github.com/acme/web&boxId=box-1&repo=',
  });
  await send('resolve repo', {
    method: 'GET',
    path: '/skill-bindings/resolve?repo=git@github.com:acme/web.git',
  });

  // /skill-machines
  await send('machines', { method: 'GET', path: '/skill-machines' });
  await send('compare api key', {
    method: 'GET',
    path: '/skill-machines/self-id/compare',
    actor: 'api-key',
  });
  await send('compare other device', {
    method: 'GET',
    path: '/skill-machines/self-id/compare',
    actor: 'device:mac-id',
  });
  await send('compare own device', {
    method: 'GET',
    path: '/skill-machines/mac-id/compare',
    actor: 'device:mac-id',
  });
  await send('compare admin token', {
    method: 'GET',
    path: '/skill-machines/mac-id/compare',
    actor: 'api-key',
    headers: { 'x-agentbox-admin-token': ADMIN },
    password: true,
  });
  await send('compare unknown', {
    method: 'GET',
    path: '/skill-machines/nope/compare',
    actor: 'session',
  });
  await send('compare ok', {
    method: 'GET',
    path: '/skill-machines/self-id/compare',
    actor: 'session',
  });
  await send('pull device', {
    method: 'POST',
    path: '/skill-machines/self-id/pull',
    actor: 'device:self-id',
    body: { names: ['pc-only'] },
  });
  await send('pull no names', {
    method: 'POST',
    path: '/skill-machines/self-id/pull',
    actor: 'session',
    body: { names: [1] },
  });
  await send('pull bad json', {
    method: 'POST',
    path: '/skill-machines/self-id/pull',
    actor: 'session',
    rawBody: 'x',
  });
  await send('pull unknown machine', {
    method: 'POST',
    path: '/skill-machines/nope/pull',
    actor: 'session',
    body: { names: ['pc-only'] },
  });
  await send('pull ok', {
    method: 'POST',
    path: '/skill-machines/self-id/pull',
    actor: 'api-key',
    headers: { 'x-agentbox-admin-token': ADMIN },
    password: true,
    body: { names: ['pc-only', 'missing'], allowFindings: true },
  });
  await send('pull skipped', {
    method: 'POST',
    path: '/skill-machines/self-id/pull',
    actor: 'session',
    body: { names: ['beta'] },
  });
  await send('send no names', {
    method: 'POST',
    path: '/skill-machines/self-id/send',
    actor: 'session',
    body: {},
  });
  await send('send ok', {
    method: 'POST',
    path: '/skill-machines/self-id/send',
    actor: 'open',
    headers: LOOPBACK,
    body: { names: ['alpha', 'from-git', 'missing'], overwrite: 'no' },
  });
  await send('send overwrite', {
    method: 'POST',
    path: '/skill-machines/self-id/send',
    actor: 'session',
    body: { names: ['alpha'], overwrite: true },
  });

  // POST /skills/{name}/propose: a box's proposal.
  globalThis.__AGENTBOX_HUB_SKILL_PROPOSALS = createSkillProposals({
    store,
    approve: () => new Promise<boolean>(() => undefined),
  });
  const proposal = (meta: unknown) => Buffer.from(JSON.stringify(meta)).toString('base64');
  await send('propose no header', { method: 'POST', path: '/skills/delta/propose', rawBody: 'x' });
  await send('propose bad header', {
    method: 'POST',
    path: '/skills/delta/propose',
    rawBody: 'x',
    headers: { 'x-agentbox-skill-proposal': '%%%' },
  });
  await send('propose no box', {
    method: 'POST',
    path: '/skills/delta/propose',
    rawBody: 'x',
    headers: { 'x-agentbox-skill-proposal': proposal({ box: { id: 'b' } }) },
  });
  await send('propose not a tarball', {
    method: 'POST',
    path: '/skills/delta/propose',
    rawBody: 'x',
    headers: { 'x-agentbox-skill-proposal': proposal({ box: { id: 'b1', name: 'one' } }) },
  });
  await send('propose ok', {
    method: 'POST',
    path: '/skills/delta/propose',
    rawBody: tarOf('delta'),
    headers: {
      'x-agentbox-skill-proposal': proposal({
        box: { id: 'b1', name: 'one' },
        agent: 'claude',
        source: { path: '/home/vscode/.claude/skills/delta' },
      }),
    },
  });

  await send('status end', { method: 'GET', path: '/skill-status' });
  await send('list end', { method: 'GET', path: '/skills' });

  const restore = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  restore('AGENTBOX_RELAY_ADMIN_TOKEN', prevEnv.admin);
  restore('AGENTBOX_HUB_TOKEN', prevEnv.token);
  restore('PATH', prevEnv.path);
  globalThis.__AGENTBOX_HUB_CUSTODY = undefined;
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  globalThis.__AGENTBOX_HUB_SKILL_PROPOSALS = undefined;
  globalThis.__AGENTBOX_HUB_DEVICES = undefined;
  return out;
}

describe('skills routes: golden responses', () => {
  it('match the recorded wire, key order included', async () => {
    const text = `${JSON.stringify(await scenario(), null, 2)}\n`;
    if (process.env.UPDATE_GOLDEN === '1') {
      writeFileSync(FIXTURE, text);
      return;
    }
    expect(text).toBe(readFileSync(FIXTURE, 'utf8'));
  }, 60_000);
});
