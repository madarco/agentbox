import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appJwt,
  GitHubAppLeaser,
  githubAppHost,
  loadGitHubAppConfig,
  type GitHubAppConfig,
} from '../src/github-app.js';

// A throwaway RSA keypair so the test signs/verifies a real RS256 JWT without
// any GitHub network access.
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const cfg: GitHubAppConfig = {
  appId: '123456',
  privateKeyPem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
};

function decodeJwtPart(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
}

describe('appJwt', () => {
  it('produces an RS256 JWT with the App id and a <10min expiry', () => {
    const nowMs = 1_700_000_000_000;
    const jwt = appJwt(cfg, nowMs);
    const [h, p, sig] = jwt.split('.');
    expect(decodeJwtPart(h!)).toEqual({ alg: 'RS256', typ: 'JWT' });
    const payload = decodeJwtPart(p!) as { iss: string; iat: number; exp: number };
    expect(payload.iss).toBe('123456');
    expect(payload.iat).toBe(Math.floor(nowMs / 1000) - 60);
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
    expect(sig && sig.length).toBeGreaterThan(0);
  });
});

describe('GitHubAppLeaser', () => {
  interface Call {
    url: string;
    method: string;
    body?: string;
  }

  function makeFetch(calls: Call[], expiresAt: string): typeof fetch {
    return (async (input: unknown, init?: { method?: string; body?: unknown }) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body as string | undefined });
      if (url.endsWith('/installation')) {
        return new Response(JSON.stringify({ id: 999 }), { status: 200 });
      }
      if (url.endsWith('/access_tokens')) {
        return new Response(JSON.stringify({ token: 'ghs_minted', expires_at: expiresAt }), {
          status: 201,
        });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;
  }

  it('leases a repo-scoped token with minimal perms', async () => {
    const calls: Call[] = [];
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const leaser = new GitHubAppLeaser(cfg, { fetchImpl: makeFetch(calls, future) });

    const leased = await leaser.leaseRepoToken('acme', 'widgets');
    expect(leased.token).toBe('ghs_minted');

    const tokenCall = calls.find((c) => c.url.endsWith('/access_tokens'));
    expect(tokenCall?.method).toBe('POST');
    const body = JSON.parse(tokenCall!.body!) as {
      repositories: string[];
      permissions: Record<string, string>;
    };
    expect(body.repositories).toEqual(['widgets']); // single repo, scoped tight
    // `workflows` lets a push that touches .github/workflows/ through.
    expect(body.permissions).toEqual({
      contents: 'write',
      pull_requests: 'write',
      workflows: 'write',
    });
    expect(calls.find((c) => c.url.includes('/repos/acme/widgets/installation'))).toBeTruthy();
  });

  it('caches the token until ~5 min before expiry (no re-mint)', async () => {
    const calls: Call[] = [];
    let clock = 1_700_000_000_000;
    const expiresAt = new Date(clock + 60 * 60 * 1000).toISOString(); // +1h
    const leaser = new GitHubAppLeaser(cfg, {
      fetchImpl: makeFetch(calls, expiresAt),
      now: () => clock,
    });

    await leaser.leaseRepoToken('acme', 'widgets');
    const mintsAfterFirst = calls.filter((c) => c.url.endsWith('/access_tokens')).length;
    expect(mintsAfterFirst).toBe(1);

    // 50 min later: still >5 min of life → served from cache, no new mint.
    clock += 50 * 60 * 1000;
    await leaser.leaseRepoToken('acme', 'widgets');
    expect(calls.filter((c) => c.url.endsWith('/access_tokens')).length).toBe(1);

    // 58 min in: <5 min left → re-mint.
    clock += 8 * 60 * 1000;
    await leaser.leaseRepoToken('acme', 'widgets');
    expect(calls.filter((c) => c.url.endsWith('/access_tokens')).length).toBe(2);
  });

  it('throws a clear error when the App is not installed on the repo', async () => {
    const fetchImpl = (async () => new Response('no', { status: 404 })) as unknown as typeof fetch;
    const leaser = new GitHubAppLeaser(cfg, { fetchImpl });
    await expect(leaser.leaseRepoToken('acme', 'widgets')).rejects.toThrow(/not installed/);
  });

  describe('isRepoInstalled', () => {
    it('returns true on a 200 installation lookup (no token minted)', async () => {
      const calls: Call[] = [];
      const leaser = new GitHubAppLeaser(cfg, {
        fetchImpl: makeFetch(calls, new Date().toISOString()),
      });
      expect(await leaser.isRepoInstalled('acme', 'widgets')).toBe(true);
      expect(calls.some((c) => c.url.endsWith('/access_tokens'))).toBe(false);
    });

    it('returns false on a 404 (not installed)', async () => {
      const fetchImpl = (async () =>
        new Response('no', { status: 404 })) as unknown as typeof fetch;
      const leaser = new GitHubAppLeaser(cfg, { fetchImpl });
      expect(await leaser.isRepoInstalled('acme', 'widgets')).toBe(false);
    });

    it('throws on a non-404 error (e.g. 500)', async () => {
      const fetchImpl = (async () =>
        new Response('boom', { status: 500 })) as unknown as typeof fetch;
      const leaser = new GitHubAppLeaser(cfg, { fetchImpl });
      await expect(leaser.isRepoInstalled('acme', 'widgets')).rejects.toThrow(/500/);
    });
  });

  it('never caches a missing installation: installing the App takes effect at once', async () => {
    let installed = false;
    const fetchImpl = (async () =>
      installed
        ? new Response(JSON.stringify({ id: 7 }), { status: 200 })
        : new Response('no', { status: 404 })) as unknown as typeof fetch;
    const leaser = new GitHubAppLeaser(cfg, { fetchImpl });
    expect(await leaser.isRepoInstalled('acme', 'widgets')).toBe(false);
    installed = true;
    expect(await leaser.isRepoInstalled('acme', 'widgets')).toBe(true);
  });

  it('re-checks a found installation after a few minutes (an uninstall shows)', async () => {
    let clock = 1_700_000_000_000;
    let installed = true;
    const fetchImpl = (async () =>
      installed
        ? new Response(JSON.stringify({ id: 7 }), { status: 200 })
        : new Response('no', { status: 404 })) as unknown as typeof fetch;
    const leaser = new GitHubAppLeaser(cfg, { fetchImpl, now: () => clock });
    expect(await leaser.isRepoInstalled('acme', 'widgets')).toBe(true);
    installed = false;
    expect(await leaser.isRepoInstalled('acme', 'widgets')).toBe(true);
    clock += 6 * 60 * 1000;
    expect(await leaser.isRepoInstalled('acme', 'widgets')).toBe(false);
  });

  it('says which permission the App lacks when GitHub refuses the token (422)', async () => {
    const fetchImpl = (async (input: unknown) =>
      String(input).endsWith('/installation')
        ? new Response(JSON.stringify({ id: 7 }), { status: 200 })
        : new Response(
            '{"message":"The permissions requested are not granted to this installation."}',
            {
              status: 422,
            },
          )) as unknown as typeof fetch;
    const leaser = new GitHubAppLeaser(cfg, { fetchImpl });
    await expect(leaser.leaseRepoToken('acme', 'widgets')).rejects.toThrow(/422.*not granted/);
  });
});

describe('an App without the workflows permission', () => {
  it('mints without it and warns once, so ordinary pushes keep working', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const logs: string[] = [];
    const fetchImpl = (async (input: unknown, init?: { body?: string }) => {
      if (String(input).endsWith('/installation')) {
        return new Response(JSON.stringify({ id: 7 }), { status: 200 });
      }
      const body = JSON.parse(init!.body!) as { permissions: Record<string, string> };
      bodies.push(body.permissions);
      if (body.permissions.workflows) return new Response('{}', { status: 422 });
      return new Response(
        JSON.stringify({ token: 'ghs_x', expires_at: new Date(Date.now() + 3600e3).toISOString() }),
        { status: 201 },
      );
    }) as unknown as typeof fetch;
    const leaser = new GitHubAppLeaser(cfg, { fetchImpl, log: (l) => logs.push(l) });
    expect((await leaser.leaseRepoToken('acme', 'a')).token).toBe('ghs_x');
    await leaser.leaseRepoToken('acme', 'b');
    expect(bodies[1]).toEqual({ contents: 'write', pull_requests: 'write' });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/no "workflows" permission/);
  });
});

describe('loadGitHubAppConfig', () => {
  const pem = cfg.privateKeyPem;

  it('reads the environment, client id included', () => {
    const got = loadGitHubAppConfig({
      GITHUB_APP_ID: '42',
      GITHUB_APP_PRIVATE_KEY: Buffer.from(pem).toString('base64'),
      GITHUB_APP_CLIENT_ID: 'Iv23abc',
    });
    expect(got).toMatchObject({ appId: '42', clientId: 'Iv23abc', privateKeyPem: pem });
  });

  it("falls back to the hub's github-app.json (key inline or by path)", () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-app-'));
    const keyPath = join(dir, 'app.pem');
    writeFileSync(keyPath, pem);
    const file = join(dir, 'github-app.json');
    writeFileSync(file, JSON.stringify({ appId: 9, clientId: 'Iv1', privateKeyPath: keyPath }));
    expect(loadGitHubAppConfig({ AGENTBOX_GITHUB_APP_FILE: file })).toMatchObject({
      appId: '9',
      clientId: 'Iv1',
      privateKeyPem: pem,
    });
    expect(loadGitHubAppConfig({ AGENTBOX_GITHUB_APP_FILE: join(dir, 'none.json') })).toBeNull();
    // A broken key in the environment does not hide the file.
    expect(
      loadGitHubAppConfig({
        GITHUB_APP_ID: '1',
        GITHUB_APP_PRIVATE_KEY: 'not a key',
        AGENTBOX_GITHUB_APP_FILE: file,
      }),
    ).toMatchObject({ appId: '9' });
  });

  it('names the web host of the API base', () => {
    expect(githubAppHost({})).toBe('github.com');
    expect(githubAppHost({ apiBaseUrl: 'https://ghe.acme.io/api/v3' })).toBe('ghe.acme.io');
  });
});
