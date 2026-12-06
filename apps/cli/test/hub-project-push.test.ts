// `agentbox hub project push` against a stubbed control box: the seed lands
// under the repo key, an unchanged tree uploads nothing but the manifest, and
// the repo is registered as a project the control box then lists. Before this,
// the push uploaded the seed and registered nothing, so the tray's Add project
// on a remote hub showed no project and no test noticed.
import { vi } from 'vitest';

vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync: mk } = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir: td } = require('node:os') as typeof import('node:os');
  process.env.HOME = mk(`${td()}/agentbox-project-push-`);
});

import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterAll, describe, expect, it } from 'vitest';
import { repoProjectKey } from '@agentbox/relay';
import { runProjectPush, type ProjectPushLog } from '../src/control-plane/project-push.js';

const HUB = 'https://hub.test';
const ORIGIN = 'https://github.com/acme/shop.git';
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

const scratch: string[] = [];
afterAll(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
});

async function makeRepo(origin: string | null): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentbox-push-repo-')));
  scratch.push(dir);
  const git = (args: string[]) => execa('git', ['-C', dir, ...args], { env: GIT_ENV });
  await git(['init', '-q']);
  await git(['config', 'user.email', 't@t.test']);
  await git(['config', 'user.name', 'T']);
  if (origin) await git(['remote', 'add', 'origin', origin]);
  await writeFile(join(dir, 'README.md'), '# shop');
  await git(['add', '.']);
  await git(['commit', '-qm', 'init']);
  // Untracked, not ignored: the seed's reason to exist.
  await writeFile(join(dir, 'notes.txt'), 'not committed yet');
  await writeFile(join(dir, '.env'), 'API_KEY=dev\n');
  return dir;
}

interface Call {
  method: string;
  path: string;
  auth: string | null;
  body?: unknown;
}

/** A control box in memory: custody list/put and `POST /projects/repo`. */
function stubHub(opts: { registerStatus?: number } = {}) {
  const custody = new Map<string, Buffer>();
  const projects = new Map<string, { id: string; name: string; originUrl: string }>();
  const calls: Call[] = [];
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const raw = req.method === 'GET' ? '' : await req.text();
    const call: Call = {
      method: req.method,
      path: decodeURIComponent(url.pathname),
      auth: req.headers.get('authorization'),
    };
    calls.push(call);
    if (url.pathname === '/api/v1/custody' && req.method === 'GET') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const entries = [...custody.entries()]
        .filter(([p]) => p.startsWith(prefix))
        .map(([p, data]) => ({
          path: p,
          size: data.length,
          sha256: createHash('sha256').update(data).digest('hex'),
          mode: 0o600,
          updatedAt: '2026-12-06T00:00:00.000Z',
        }));
      return json(200, { enabled: true, entries });
    }
    if (url.pathname.startsWith('/api/v1/custody/') && req.method === 'PUT') {
      const blob = url.pathname.startsWith('/api/v1/custody/blob/');
      const p = decodeURIComponent(
        url.pathname.slice((blob ? '/api/v1/custody/blob/' : '/api/v1/custody/').length),
      );
      const data = blob
        ? Buffer.from(raw, 'binary')
        : Buffer.from((JSON.parse(raw) as { data: string }).data, 'base64');
      call.body = p;
      const before = custody.get(p);
      custody.set(p, data);
      const sha256 = createHash('sha256').update(data).digest('hex');
      return json(200, { changed: !before || !before.equals(data), sha256 });
    }
    if (url.pathname === '/api/v1/projects/repo' && req.method === 'POST') {
      if (opts.registerStatus) {
        return json(opts.registerStatus, { error: { code: 'not_found', message: 'no route' } });
      }
      const body = JSON.parse(raw) as { repoUrl: string; slug?: string };
      const { repoUrl } = body;
      call.body = body;
      const id = repoProjectKey(repoUrl)!;
      const known = projects.get(id);
      const project = known ?? { id, name: 'shop', originUrl: repoUrl };
      projects.set(id, project);
      const at = '2026-12-06T00:00:00.000Z';
      return json(200, { project: { ...project, createdAt: at, updatedAt: at }, created: !known });
    }
    return json(404, { error: { code: 'not_found', message: `no route ${url.pathname}` } });
  }) as typeof fetch;
  return { fetchImpl, calls, custody, projects };
}

function capture(): ProjectPushLog & { lines: string[] } {
  const lines: string[] = [];
  const add = (lvl: string) => (l: string) => lines.push(`${lvl}: ${l}`);
  return {
    lines,
    info: add('info'),
    warn: add('warn'),
    error: add('error'),
    success: add('success'),
  };
}

const remote = { url: HUB, apiKey: 'k_test', remote: true };
const up = () => Promise.resolve(true);

describe('hub project push', () => {
  it('uploads the seed under the repo key and registers the repo as a project', async () => {
    const root = await makeRepo(ORIGIN);
    const hub = stubHub();
    const log = capture();
    const res = await runProjectPush({
      target: remote,
      root,
      log,
      fetchImpl: hub.fetchImpl,
      probe: up,
    });
    expect(res.ok).toBe(true);
    expect(res.slug).toBe('github.com__acme__shop');
    const paths = [...hub.custody.keys()].sort();
    expect(paths).toContain('projects/github.com__acme__shop/seed/manifest.json');
    expect(paths).toContain('projects/github.com__acme__shop/seed/untracked.tar.gz');
    expect(paths).toContain('projects/github.com__acme__shop/seed/env.tar.gz');
    const manifest = JSON.parse(
      hub.custody.get('projects/github.com__acme__shop/seed/manifest.json')!.toString('utf8'),
    ) as { originUrl?: string };
    expect(manifest.originUrl).toBe(ORIGIN);
    // The manifest is written after every blob it names.
    const puts = hub.calls.filter((c) => c.method === 'PUT').map((c) => c.body);
    expect(puts.at(-1)).toBe('projects/github.com__acme__shop/seed/manifest.json');
    // Registered after the seed, by the API key, under the repo key.
    const reg = hub.calls.filter((c) => c.path === '/api/v1/projects/repo');
    expect(reg).toHaveLength(1);
    expect(reg[0]).toMatchObject({
      method: 'POST',
      auth: 'Bearer k_test',
      body: { repoUrl: ORIGIN },
    });
    expect(hub.calls.indexOf(reg[0]!)).toBeGreaterThan(
      hub.calls.findIndex((c) => c.body === 'projects/github.com__acme__shop/seed/manifest.json'),
    );
    expect(res.project).toMatchObject({ id: repoProjectKey(ORIGIN), created: true });
    expect(log.lines.join('\n')).toContain('Registered project shop on the control box');
  });

  it('skips unchanged blobs on a re-push and finds the project already registered', async () => {
    const root = await makeRepo(ORIGIN);
    const hub = stubHub();
    await runProjectPush({
      target: remote,
      root,
      log: capture(),
      fetchImpl: hub.fetchImpl,
      probe: up,
    });
    hub.calls.length = 0;
    const log = capture();
    const res = await runProjectPush({
      target: remote,
      root,
      log,
      fetchImpl: hub.fetchImpl,
      probe: up,
    });
    expect(res.ok).toBe(true);
    // Only the manifest (it records when it was captured) goes up again.
    const puts = hub.calls.filter((c) => c.method === 'PUT').map((c) => c.body);
    expect(puts).toEqual(['projects/github.com__acme__shop/seed/manifest.json']);
    expect(res.project).toMatchObject({ id: repoProjectKey(ORIGIN), created: false });
    expect(hub.projects.size).toBe(1);
    expect(log.lines.join('\n')).toContain('Already registered project shop');
  });

  it('--force re-uploads everything', async () => {
    const root = await makeRepo(ORIGIN);
    const hub = stubHub();
    await runProjectPush({
      target: remote,
      root,
      log: capture(),
      fetchImpl: hub.fetchImpl,
      probe: up,
    });
    hub.calls.length = 0;
    await runProjectPush({
      target: remote,
      root,
      force: true,
      log: capture(),
      fetchImpl: hub.fetchImpl,
      probe: up,
    });
    expect(hub.calls.filter((c) => c.method === 'PUT').length).toBeGreaterThanOrEqual(3);
  });

  it('--project sets the custody slug and tells the control box, under the same project id', async () => {
    const root = await makeRepo(ORIGIN);
    const hub = stubHub();
    const res = await runProjectPush({
      target: remote,
      root,
      project: 'my shop',
      log: capture(),
      fetchImpl: hub.fetchImpl,
      probe: up,
    });
    expect(res.slug).toBe('my-shop');
    expect([...hub.custody.keys()].every((p) => p.startsWith('projects/my-shop/seed/'))).toBe(true);
    expect(res.project?.id).toBe(repoProjectKey(ORIGIN));
    const reg = hub.calls.find((c) => c.path === '/api/v1/projects/repo');
    expect(reg?.body).toEqual({ repoUrl: ORIGIN, slug: 'my-shop' });
  });

  it('sends a credential-free URL', async () => {
    const root = await makeRepo('https://x-access-token:ghs_secret@github.com/acme/shop.git');
    const hub = stubHub();
    await runProjectPush({
      target: remote,
      root,
      log: capture(),
      fetchImpl: hub.fetchImpl,
      probe: up,
    });
    const reg = hub.calls.find((c) => c.path === '/api/v1/projects/repo');
    expect(reg?.body).toEqual({ repoUrl: 'https://github.com/acme/shop.git' });
  });

  it('refuses a folder with no origin, before sending anything', async () => {
    const root = await makeRepo(null);
    const hub = stubHub();
    const log = capture();
    const res = await runProjectPush({
      target: remote,
      root,
      log,
      fetchImpl: hub.fetchImpl,
      probe: up,
    });
    expect(res.ok).toBe(false);
    expect(hub.calls).toHaveLength(0);
    expect(log.lines.join('\n')).toMatch(/has no git `origin` remote.*git remote add origin/s);
  });

  it('reports an unreachable control box as not registered', async () => {
    const root = await makeRepo(ORIGIN);
    const hub = stubHub();
    const log = capture();
    const res = await runProjectPush({
      target: remote,
      root,
      log,
      fetchImpl: hub.fetchImpl,
      probe: () => Promise.resolve(false),
    });
    expect(res.ok).toBe(false);
    expect(hub.calls).toHaveLength(0);
    expect(log.lines.join('\n')).toContain('The project is NOT registered');
  });

  it("pushes a folder with no origin to this machine's own hub under its folder name", async () => {
    const root = await makeRepo(null);
    const hub = stubHub();
    const res = await runProjectPush({
      target: { url: HUB, apiKey: 'k_local', remote: false },
      root,
      log: capture(),
      fetchImpl: hub.fetchImpl,
      probe: up,
    });
    expect(res.ok).toBe(true);
    expect([...hub.custody.keys()].some((p) => p.endsWith('/seed/manifest.json'))).toBe(true);
    expect(hub.calls.some((c) => c.path === '/api/v1/projects/repo')).toBe(false);
  });

  it("does not register on this machine's own hub, which lists the folder itself", async () => {
    const root = await makeRepo(ORIGIN);
    const hub = stubHub();
    const res = await runProjectPush({
      target: { url: HUB, apiKey: 'k_local', remote: false },
      root,
      log: capture(),
      fetchImpl: hub.fetchImpl,
      probe: up,
    });
    expect(res.ok).toBe(true);
    expect(hub.custody.size).toBeGreaterThan(0);
    expect(hub.calls.some((c) => c.path === '/api/v1/projects/repo')).toBe(false);
  });

  it('keeps the seed and warns on a control box older than the register route', async () => {
    const root = await makeRepo(ORIGIN);
    const hub = stubHub({ registerStatus: 405 });
    const log = capture();
    const res = await runProjectPush({
      target: remote,
      root,
      log,
      fetchImpl: hub.fetchImpl,
      probe: up,
    });
    expect(res.ok).toBe(true);
    expect(res.project).toBeUndefined();
    expect(log.lines.join('\n')).toContain('Upgrade the control box');
  });
});
