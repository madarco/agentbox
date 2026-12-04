import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dir: string;
vi.mock('@agentbox/sandbox-core', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-core')>()),
  secretsEnvPath: () => join(dir, 'secrets.env'),
}));
const { hubGitTokenHost, loadHubGitToken } = await import('../lib/git-auth');

const KEYS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST'] as const;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hub-git-auth-'));
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('loadHubGitToken and GH_HOST', () => {
  it('reads GH_HOST from secrets.env with the token there', () => {
    writeFileSync(join(dir, 'secrets.env'), 'GH_TOKEN=ghp_file\nGH_HOST=ghe.example.com\n');
    expect(loadHubGitToken()).toBe('ghp_file');
    expect(hubGitTokenHost()).toBe('ghe.example.com');
  });

  it('reads GH_HOST from secrets.env when the token comes from the process env', () => {
    process.env.GH_TOKEN = 'ghp_env';
    writeFileSync(join(dir, 'secrets.env'), 'GH_HOST=ghe.example.com\n');
    expect(loadHubGitToken()).toBe('ghp_env');
    expect(hubGitTokenHost()).toBe('ghe.example.com');
  });

  it('a GH_HOST already in the process env wins', () => {
    process.env.GH_TOKEN = 'ghp_env';
    process.env.GH_HOST = 'ghe.env.example';
    writeFileSync(join(dir, 'secrets.env'), 'GH_HOST=ghe.file.example\n');
    loadHubGitToken();
    expect(hubGitTokenHost()).toBe('ghe.env.example');
  });

  it('github.com without any GH_HOST', () => {
    process.env.GH_TOKEN = 'ghp_env';
    expect(loadHubGitToken()).toBe('ghp_env');
    expect(hubGitTokenHost()).toBe('github.com');
  });
});
