import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { log } from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HubApiError } from '../src/control-plane/hub-api-client.js';
import {
  readDeployEnvGitToken,
  registerHubDefaultGitAccount,
} from '../src/control-plane/hub-default-git-account.js';

vi.mock('@clack/prompts', () => ({ log: { success: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hub-default-git-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('readDeployEnvGitToken', () => {
  it('reads GH_TOKEN and GH_HOST from the deploy env', async () => {
    const p = join(dir, 'env');
    writeFileSync(p, '# x\nGH_TOKEN=ghp_abc\nexport GH_HOST="GHE.Example.com"\nOTHER=1\n');
    expect(await readDeployEnvGitToken(p)).toEqual({ token: 'ghp_abc', host: 'ghe.example.com' });
    writeFileSync(p, 'GH_TOKEN=ghp_abc\n');
    expect(await readDeployEnvGitToken(p)).toEqual({ token: 'ghp_abc', host: 'github.com' });
    writeFileSync(p, 'GITHUB_APP_ID=1\n');
    expect(await readDeployEnvGitToken(p)).toBeNull();
    expect(await readDeployEnvGitToken(join(dir, 'missing'))).toBeNull();
  });
});

describe('registerHubDefaultGitAccount', () => {
  const git = { token: 'ghp_abc', host: 'github.com' };

  it('sends the token with source hub-default and no owners', async () => {
    const addGitAccount = vi.fn().mockResolvedValue({
      account: {
        host: 'github.com',
        login: 'me',
        owners: ['me'],
        source: 'hub-default',
        addedAt: '',
      },
      check: {},
      warnings: [],
      moved: [],
    });
    expect(await registerHubDefaultGitAccount({ addGitAccount }, git)).toBe('added');
    expect(addGitAccount).toHaveBeenCalledWith({
      host: 'github.com',
      owners: [],
      token: 'ghp_abc',
      source: 'hub-default',
    });
  });

  it('an older hub that does not know the source is not an error', async () => {
    const addGitAccount = vi
      .fn()
      .mockRejectedValue(
        new HubApiError('source must be one of token, gh-user', 'invalid_request', 400),
      );
    expect(await registerHubDefaultGitAccount({ addGitAccount }, git)).toBe('unsupported');
    const failing = vi.fn().mockRejectedValue(new HubApiError('down', 'backend_unavailable', 503));
    expect(await registerHubDefaultGitAccount({ addGitAccount: failing }, git)).toBe('failed');
  });

  it('a hub without users needs nothing and says nothing', async () => {
    const warn = vi.mocked(log.warn);
    warn.mockClear();
    const addGitAccount = vi
      .fn()
      .mockRejectedValue(
        new HubApiError('this hub has no users: its default GitHub token …', 'conflict', 409),
      );
    expect(await registerHubDefaultGitAccount({ addGitAccount }, git)).toBe('not-needed');
    expect(warn).not.toHaveBeenCalled();
  });

  it('promises a retry at the next start only when the hub will make one', async () => {
    const warn = vi.mocked(log.warn);
    const said = async (e: Error): Promise<string> => {
      warn.mockClear();
      await registerHubDefaultGitAccount({ addGitAccount: vi.fn().mockRejectedValue(e) }, git);
      return String(warn.mock.calls[0]?.[0]);
    };
    const retried = /tries again at its next start/;
    expect(await said(new Error('fetch failed'))).toMatch(retried);
    expect(await said(new HubApiError('down', 'backend_unavailable', 503))).toMatch(retried);
    expect(
      await said(
        new HubApiError('could not check the token with github.com: timeout', 'conflict', 409),
      ),
    ).toMatch(retried);
    expect(
      await said(new HubApiError('github.com refused this token (401): …', 'invalid_request', 400)),
    ).not.toMatch(retried);
    expect(
      await said(
        new HubApiError(
          'github.com: every owner this token serves already uses another account',
          'conflict',
          409,
        ),
      ),
    ).not.toMatch(retried);
    expect(
      await said(
        new HubApiError('This hub authenticates to GitHub with a GitHub App', 'conflict', 409),
      ),
    ).not.toMatch(retried);
  });
});
