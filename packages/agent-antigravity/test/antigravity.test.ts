import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentLaunchFlags, agentLaunchPrelude } from '@agentbox/core';
import { resolveAgentSpec } from '@agentbox/sandbox-core';
import {
  antigravityTokenIsReal,
  buildAntigravityLoginRunArgv,
  buildAntigravityLoginScript,
  buildAntigravityMounts,
  stageAntigravityCredentialsForUpload,
} from '../src/index.js';
import { antigravityRuntime } from '../src/cli/index.js';

const spec = resolveAgentSpec('antigravity');
const TOKEN_REL = 'antigravity-cli/antigravity-oauth-token-unified';
// Shape only; values are fixtures.
const REAL_TOKEN = JSON.stringify({
  token: { access_token: 'a', token_type: 'Bearer', refresh_token: 'r', expiry: 'x' },
  auth_method: 'oauth',
});

const dirs: string[] = [];
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), 'agy-test-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe('antigravity registry row', () => {
  it('keeps the token a real file in ~/.gemini, never on the creds mount', () => {
    const cred = spec.credential!;
    expect(cred.boxRelPath).toBe(TOKEN_REL);
    expect(cred.boxAbsPath).toBe(`/home/vscode/.gemini/${TOKEN_REL}`);
    expect(cred.cloudMountPath).toBe('/home/vscode/.gemini');
    expect(cred.bindMountable).toBe(false);
    expect(cred.companions).toEqual(['antigravity-oauth-token-unified-session']);
  });

  it('declares no named accounts and no model-auth source', () => {
    expect(spec.accountKinds).toBeUndefined();
    expect(spec.modelAuth).toBeUndefined();
  });

  it('never syncs the token, the onboarding cache or a Gemini CLI login', () => {
    const cli = spec.staticPaths.find((p) => p.hostHomeRel.join('/') === '.gemini/antigravity-cli');
    expect(cli?.exclude).toEqual(
      expect.arrayContaining([
        'antigravity-oauth-token-unified',
        'antigravity-oauth-token-unified-session',
        'cache',
      ]),
    );
    // An allowlist of two dirs: `~/.gemini/oauth_creds.json` is never shipped.
    expect(spec.staticPaths.map((p) => p.hostHomeRel.join('/')).sort()).toEqual([
      '.gemini/antigravity-cli',
      '.gemini/config',
    ]);
  });

  it('launches with the box-only settings and creates the session marker', () => {
    const flags = agentLaunchFlags(spec);
    expect(flags[0]).toBe('--settings');
    expect(JSON.parse(flags[1]!)).toMatchObject({ trustedWorkspaces: ['/workspace'] });
    const prelude = agentLaunchPrelude(spec);
    expect(prelude).toContain(`/home/vscode/.gemini/${TOKEN_REL}-session`);
    // The cloud launcher wraps the prelude in single quotes.
    expect(prelude).not.toContain("'");
  });
});

describe('antigravity auth shape', () => {
  it('needs a refresh token', async () => {
    const d = await tmp();
    await writeFile(join(d, 'real'), REAL_TOKEN);
    await writeFile(join(d, 'empty'), JSON.stringify({ token: { access_token: 'a' } }));
    await writeFile(join(d, 'junk'), 'not json');
    expect(await antigravityTokenIsReal(join(d, 'real'))).toBe(true);
    expect(await antigravityTokenIsReal(join(d, 'empty'))).toBe(false);
    expect(await antigravityTokenIsReal(join(d, 'junk'))).toBe(false);
    expect(await antigravityTokenIsReal(join(d, 'missing'))).toBe(false);
  });
});

describe('antigravity cloud credential stager', () => {
  it('stages the token one dir down with its empty marker', async () => {
    const home = await tmp();
    await mkdir(join(home, '.agentbox'), { recursive: true });
    await writeFile(join(home, '.agentbox', 'antigravity-credentials.json'), REAL_TOKEN);
    const staged = await stageAntigravityCredentialsForUpload({ hostHome: home });
    try {
      expect(staged.tarballPath).toBeTruthy();
      const out = await tmp();
      execFileSync('tar', ['-xzf', staged.tarballPath!, '-C', out]);
      const token = await stat(join(out, TOKEN_REL));
      const marker = await stat(join(out, `${TOKEN_REL}-session`));
      expect(token.size).toBeGreaterThan(0);
      expect(token.mode & 0o777).toBe(0o600);
      expect(marker.size).toBe(0);
    } finally {
      await staged.cleanup();
    }
  });

  it('stages nothing without a real login', async () => {
    const home = await tmp();
    const staged = await stageAntigravityCredentialsForUpload({ hostHome: home });
    expect(staged.tarballPath).toBeNull();
  });
});

describe('antigravity docker surface', () => {
  it('forwards only the declared env keys and disables self-update', () => {
    const m = buildAntigravityMounts(
      { volume: 'v' },
      { GEMINI_API_KEY: 'k', GOOGLE_API_KEY: 'nope', HOME: '/x' },
    );
    expect(m.extraVolumes).toEqual(['v:/home/vscode/.gemini']);
    expect(m.env).toEqual({ GEMINI_API_KEY: 'k', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  });

  it('runs onboarding once after login, never pre-accepting it', () => {
    const script = buildAntigravityLoginScript();
    expect(script).toContain('agy login --no-browser "$@"');
    expect(script).toContain('onboardingComplete');
    // It only reads onboarding.json; agy writes it when the user finishes.
    expect(script).not.toMatch(/>\s*\S*onboarding\.json/);
    const argv = buildAntigravityLoginRunArgv({ volume: 'v', image: 'img', extraArgs: ['--x'] });
    expect(argv).toContain('DISPLAY=');
    expect(argv.at(-1)).toBe('--x');
  });

  it('adds the bypass flag unless the user chose a mode', () => {
    const apply = antigravityRuntime.skipPermissions!.apply;
    const on = { antigravity: { dangerouslySkipPermissions: true } } as never;
    const off = { antigravity: { dangerouslySkipPermissions: false } } as never;
    expect(apply(['-i', 'hi'], on)).toContain('--dangerously-skip-permissions');
    expect(apply(['--mode', 'plan'], on)).not.toContain('--dangerously-skip-permissions');
    expect(apply([], off)).not.toContain('--dangerously-skip-permissions');
  });
});

describe('antigravity pull labels', () => {
  it('resolves both groups under ~/.gemini', async () => {
    const { antigravityStagedItems } = await import('../src/index.js');
    expect(
      antigravityStagedItems(['settings.json', 'config/hooks.json']).map((i) => i.rel),
    ).toEqual(['antigravity-cli/settings.json', 'config/hooks.json']);
  });
});

describe('antigravity cloud launcher', () => {
  it('execs the registry binary, not the agent id', async () => {
    const { buildCloudAttachInnerCommand } = await import('@agentbox/sandbox-cloud');
    expect(buildCloudAttachInnerCommand('antigravity', [])).toMatch(/exec agy /);
    expect(buildCloudAttachInnerCommand('antigravity', ['-c'])).toMatch(/exec agy "/);
  });
});
