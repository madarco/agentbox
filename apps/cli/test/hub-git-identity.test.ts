import { describe, expect, it } from 'vitest';
import {
  describeHubGitIdentityOffer,
  describeOwnGitIdentityOffer,
  offerHubGitIdentity,
  offerOwnGitIdentity,
} from '../src/control-plane/hub-git-identity.js';
import { gitIdentityWrite } from '../src/commands/hub-devices.js';

const ADA = { name: 'Ada Lovelace', email: 'ada@example.com' };

function fakeHub(answer: { status: number; body: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status }));
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('offering this PC identity to a hub it enrolls on', () => {
  it('PUTs the identity with ifUnset, so a chosen default is never replaced', async () => {
    const hub = fakeHub({ status: 200, body: { identity: ADA } });
    const r = await offerHubGitIdentity({
      url: 'https://hub.example.com/',
      bearer: 'tok',
      fetch: hub.f,
      readIdentity: () => ADA,
    });
    expect(r).toEqual({ outcome: 'set', identity: ADA });
    expect(hub.calls).toHaveLength(1);
    expect(hub.calls[0]?.url).toBe('https://hub.example.com/api/v1/settings/git-identity');
    expect(hub.calls[0]?.init.method).toBe('PUT');
    expect(JSON.parse(String(hub.calls[0]?.init.body))).toEqual({ identity: ADA, ifUnset: true });
    expect(describeHubGitIdentityOffer(r)).toContain('Ada Lovelace <ada@example.com>');
  });

  it('reports a hub that already had one, and says nothing about it', async () => {
    const team = { name: 'Team', email: 'team@example.com' };
    const hub = fakeHub({ status: 200, body: { identity: team, unchanged: true } });
    const r = await offerHubGitIdentity({
      url: 'https://hub.example.com',
      bearer: 'tok',
      fetch: hub.f,
      readIdentity: () => ADA,
    });
    expect(r).toEqual({ outcome: 'kept', identity: team });
    expect(describeHubGitIdentityOffer(r)).toBeNull();
  });

  it('sends nothing when this PC has no identity', async () => {
    const hub = fakeHub({ status: 200, body: {} });
    const r = await offerHubGitIdentity({
      url: 'https://hub.example.com',
      bearer: 'tok',
      fetch: hub.f,
      readIdentity: () => undefined,
    });
    expect(r.outcome).toBe('no-local-identity');
    expect(hub.calls).toHaveLength(0);
  });

  it('treats an older hub (404) as unsupported, quietly', async () => {
    const hub = fakeHub({ status: 404, body: {} });
    const r = await offerHubGitIdentity({
      url: 'https://hub.example.com',
      bearer: 'tok',
      fetch: hub.f,
      readIdentity: () => ADA,
    });
    expect(r).toEqual({ outcome: 'unsupported', status: 404 });
    expect(describeHubGitIdentityOffer(r)).toBeNull();
  });
});

/** A hub answering per method + path. */
function routedHub(routes: Record<string, { status: number; body: unknown }>) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const f = ((url: string, init: RequestInit) => {
    const method = init.method ?? 'GET';
    const path = new URL(url).pathname;
    calls.push({ method, path, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const a = routes[`${method} ${path}`] ?? {
      status: 404,
      body: { error: { code: 'not_found' } },
    };
    return Promise.resolve(new Response(JSON.stringify(a.body), { status: a.status }));
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('`hub login` on a hub with users sets the person their own identity', () => {
  const opts = (f: typeof fetch, read = () => ADA as typeof ADA | undefined) => ({
    url: 'https://hub.example.com',
    bearer: 'device-token',
    fetch: f,
    readIdentity: read,
  });

  it('sets it when they have none, never the hub-wide default', async () => {
    const hub = routedHub({
      'GET /api/v1/me/git-identity': { status: 200, body: { identity: null, effective: null } },
      'PUT /api/v1/me/git-identity': {
        status: 200,
        body: { identity: ADA, effective: { ...ADA, source: 'owner-profile' } },
      },
    });
    const r = await offerOwnGitIdentity(opts(hub.f));
    expect(r).toEqual({ outcome: 'set-own', identity: ADA });
    expect(hub.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/v1/me/git-identity',
      'PUT /api/v1/me/git-identity',
    ]);
    expect(hub.calls[1]?.body).toEqual({ identity: ADA });
    expect(describeOwnGitIdentityOffer(r)).toContain('agentbox hub git-identity');
  });

  it('keeps one they chose', async () => {
    const mine = { name: 'Ada L.', email: 'ada@work.example.com' };
    const hub = routedHub({
      'GET /api/v1/me/git-identity': { status: 200, body: { identity: mine, effective: null } },
    });
    expect(await offerOwnGitIdentity(opts(hub.f))).toEqual({ outcome: 'kept-own', identity: mine });
    expect(hub.calls).toHaveLength(1);
  });

  it('says how to set it when this PC has none', async () => {
    const hub = routedHub({
      'GET /api/v1/me/git-identity': { status: 200, body: { identity: null, effective: null } },
    });
    const r = await offerOwnGitIdentity(opts(hub.f, () => undefined));
    expect(r.outcome).toBe('no-local-identity');
    expect(describeOwnGitIdentityOffer(r)).toMatch(/hub git-identity --name/);
  });

  it('an older hub that refuses a device on /me gets the hub default offer, as before', async () => {
    const hub = routedHub({
      'GET /api/v1/me/git-identity': { status: 401, body: { error: { code: 'unauthorized' } } },
      'PUT /api/v1/settings/git-identity': { status: 200, body: { identity: ADA } },
    });
    const r = await offerOwnGitIdentity(opts(hub.f));
    expect(r).toMatchObject({ outcome: 'hub-default', result: { outcome: 'set' } });
  });
});

describe('`hub git-identity` flags', () => {
  const git = () => ADA;
  it('reads with no flag, writes a full pair, the git config, or a clear', () => {
    expect(gitIdentityWrite({}, git)).toBeUndefined();
    expect(gitIdentityWrite({ name: ' Ada ', email: 'ada@example.com' }, git)).toEqual({
      name: 'Ada',
      email: 'ada@example.com',
    });
    expect(gitIdentityWrite({ fromGit: true }, git)).toEqual(ADA);
    expect(gitIdentityWrite({ clear: true }, git)).toBeNull();
  });
  it('refuses half a pair, or two ways at once', () => {
    expect(() => gitIdentityWrite({ name: 'Ada' }, git)).toThrow(/both --name and --email/);
    expect(() => gitIdentityWrite({ clear: true, fromGit: true }, git)).toThrow(/one of them/);
    expect(() => gitIdentityWrite({ fromGit: true }, () => undefined)).toThrow(/git config/);
  });
});
