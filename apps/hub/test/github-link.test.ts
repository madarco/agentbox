import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitHubLinks, noreplyAddress, oauthBase } from '../app/(user)/lib/github-link';

const MIN = 60_000;
const APP = { appId: '1', privateKeyPem: 'unused', clientId: 'Iv23test' };

interface Call {
  url: string;
  body: Record<string, string>;
  auth?: string;
}

/**
 * A fake GitHub: the token endpoint rotates both tokens on every refresh and
 * answers `incorrect_client_credentials` to a refresh token already used.
 */
function fakeGitHub(opts: { deny?: boolean; devicePolls?: number } = {}) {
  const calls: Call[] = [];
  let n = 0;
  const used = new Set<string>();
  let polls = 0;
  const valid = new Set<string>();
  const fetchImpl = (async (
    input: unknown,
    init?: { body?: string; headers?: Record<string, string> },
  ) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(init.body) as Record<string, string>) : {};
    calls.push({ url, body, auth: init?.headers?.Authorization });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (url.endsWith('/login/device/code')) {
      return json({
        device_code: 'dev1',
        user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 0,
      });
    }
    if (url.endsWith('/login/oauth/access_token')) {
      if (body.grant_type === 'refresh_token') {
        if (opts.deny || used.has(body.refresh_token!) || !body.refresh_token) {
          return json({ error: 'incorrect_client_credentials' });
        }
        used.add(body.refresh_token!);
      } else if (body.grant_type?.includes('device_code')) {
        polls++;
        if (polls < (opts.devicePolls ?? 1)) return json({ error: 'authorization_pending' });
      }
      n++;
      const access = `ghu_access${String(n)}`;
      valid.add(access);
      return json({
        access_token: access,
        expires_in: 8 * 3600,
        refresh_token: `ghr_refresh${String(n)}`,
        refresh_token_expires_in: 180 * 86400,
      });
    }
    const token = init?.headers?.Authorization?.replace('Bearer ', '') ?? '';
    if (!valid.has(token)) return json({ message: 'Bad credentials' }, 401);
    if (url.endsWith('/user')) return json({ login: 'Ada', id: 42, email: 'private@ada.dev' });
    if (url.includes('/user/installations?')) {
      return json({
        installations: [{ id: 5, account: { login: 'acme' }, repository_selection: 'all' }],
      });
    }
    if (url.includes('/user/installations/5/repositories')) {
      return json({ repositories: [{ full_name: 'acme/mu-test' }] });
    }
    return json({}, 404);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl, valid };
}

function links(fetchImpl: typeof fetch, clock: { t: number }) {
  return new GitHubLinks({
    dir: mkdtempSync(join(tmpdir(), 'gh-links-')),
    fetchImpl,
    now: () => clock.t,
    app: () => APP,
    minPollMs: 1,
  });
}

async function linkVia(l: GitHubLinks, userId: string): Promise<void> {
  await l.startDeviceFlow(userId);
  for (let i = 0; i < 100 && l.session(userId)?.state === 'pending'; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('GitHub link: device flow', () => {
  it('links with the client id only and stores login, id and noreply, never the email', async () => {
    const gh = fakeGitHub({ devicePolls: 2 });
    const clock = { t: Date.parse('2026-12-03T10:00:00Z') };
    const l = links(gh.fetchImpl, clock);
    const started = await l.startDeviceFlow('user1');
    expect(started).toMatchObject({ userCode: 'ABCD-1234', state: 'pending' });
    await linkVia(l, 'user1');
    expect(l.session('user1')?.state).toBe('linked');
    const rec = await l.read('user1');
    expect(rec).toMatchObject({
      login: 'Ada',
      id: 42,
      noreply: '42+Ada@users.noreply.github.com',
      accessToken: 'ghu_access1',
      refreshToken: 'ghr_refresh1',
      accessTokenExpiresAt: '2026-12-03T18:00:00.000Z',
    });
    const raw = readFileSync(l.pathFor('user1'), 'utf8');
    expect(raw).not.toContain('private@ada.dev');
    expect(statSync(l.pathFor('user1')).mode & 0o777).toBe(0o600);
    for (const c of gh.calls.filter((c) => c.url.includes('/login/'))) {
      expect(c.body.client_id).toBe('Iv23test');
      expect(c.body).not.toHaveProperty('client_secret');
    }
  });

  it('refuses a user id that could leave the folder', () => {
    const l = links(fakeGitHub().fetchImpl, { t: 0 });
    expect(() => l.pathFor('../x')).toThrow(/bad user id/);
  });
});

describe('GitHub link: refresh', () => {
  it('keeps the token while more than 10 minutes are left, refreshes at 10', async () => {
    const gh = fakeGitHub();
    const clock = { t: Date.parse('2026-12-03T10:00:00Z') };
    const l = links(gh.fetchImpl, clock);
    await linkVia(l, 'u');
    clock.t += 8 * 3600e3 - 11 * MIN;
    expect(await l.accessToken('u')).toBe('ghu_access1');
    clock.t += 1 * MIN;
    expect(await l.accessToken('u')).toBe('ghu_access2');
    // Rotated pair stored before it was handed out.
    expect(await l.read('u')).toMatchObject({
      accessToken: 'ghu_access2',
      refreshToken: 'ghr_refresh2',
    });
    const refresh = gh.calls.find((c) => c.body.grant_type === 'refresh_token');
    expect(refresh?.body).toEqual({
      client_id: 'Iv23test',
      grant_type: 'refresh_token',
      refresh_token: 'ghr_refresh1',
    });
  });

  it('a 401 forces one refresh and retries', async () => {
    const gh = fakeGitHub();
    const clock = { t: Date.parse('2026-12-03T10:00:00Z') };
    const l = links(gh.fetchImpl, clock);
    await linkVia(l, 'u');
    gh.valid.delete('ghu_access1'); // GitHub revoked it early
    const reach = await l.reach('u');
    expect(reach?.installations).toEqual([
      { account: 'acme', all: true, repositories: ['acme/mu-test'] },
    ]);
    expect((await l.read('u'))?.accessToken).toBe('ghu_access2');
  });

  it('a broken refresh chain marks the link for re-authorization', async () => {
    const gh = fakeGitHub({ deny: true });
    const clock = { t: Date.parse('2026-12-03T10:00:00Z') };
    const l = links(gh.fetchImpl, clock);
    await linkVia(l, 'u');
    clock.t += 8 * 3600e3;
    expect(await l.accessToken('u')).toBeNull();
    expect((await l.read('u'))?.needsReauth).toBe(true);
    // No further refresh attempts once marked.
    const before = gh.calls.length;
    expect(await l.accessToken('u')).toBeNull();
    expect(gh.calls.length).toBe(before);
  });

  it('an expired refresh token needs re-authorization without asking GitHub', async () => {
    const gh = fakeGitHub();
    const clock = { t: Date.parse('2026-12-03T10:00:00Z') };
    const l = links(gh.fetchImpl, clock);
    await linkVia(l, 'u');
    clock.t += 181 * 86400e3;
    const before = gh.calls.length;
    expect(await l.accessToken('u')).toBeNull();
    expect(gh.calls.length).toBe(before);
  });

  it('two concurrent callers refresh once (per-user lock)', async () => {
    const gh = fakeGitHub();
    const clock = { t: Date.parse('2026-12-03T10:00:00Z') };
    const l = links(gh.fetchImpl, clock);
    await linkVia(l, 'u');
    clock.t += 8 * 3600e3 - 5 * MIN;
    const [a, b] = await Promise.all([l.accessToken('u'), l.accessToken('u')]);
    expect(a).toBe('ghu_access2');
    expect(b).toBe('ghu_access2');
    expect(gh.calls.filter((c) => c.body.grant_type === 'refresh_token')).toHaveLength(1);
  });

  it('remove forgets the tokens', async () => {
    const gh = fakeGitHub();
    const l = links(gh.fetchImpl, { t: Date.parse('2026-12-03T10:00:00Z') });
    await linkVia(l, 'u');
    expect(await l.remove('u')).toBe(true);
    expect(await l.read('u')).toBeNull();
    expect(await l.accessToken('u')).toBeNull();
  });
});

describe('helpers', () => {
  it('noreply uses the id form', () => {
    expect(noreplyAddress(7, 'bob')).toBe('7+bob@users.noreply.github.com');
  });
  it('oauth base for github.com and GHES', () => {
    expect(oauthBase({})).toBe('https://github.com');
    expect(oauthBase({ apiBaseUrl: 'https://ghe.acme.io/api/v3' })).toBe('https://ghe.acme.io');
  });
});
