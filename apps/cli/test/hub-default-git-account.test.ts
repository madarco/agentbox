import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
});
