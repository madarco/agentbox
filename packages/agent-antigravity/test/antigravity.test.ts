import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentLaunchFlags, agentLaunchPrelude, BOX_SKILLS_LIBRARY_DIR } from '@agentbox/core';
import { resolveAgentSpec } from '@agentbox/sandbox-core';
import {
  accountSuppressKeys,
  applyAccountEnv,
  assertUnattendedStartReady,
  resolveModelAuthSources,
  UnattendedStartError,
} from '@agentbox/sandbox-core';
import { agentSpecProblem } from '@agentbox/agent-registry';
import { buildCloudAgentEnv } from '@agentbox/sandbox-cloud';
import { sessionAccountPolicy } from '@agentbox/sandbox-docker';
import {
  antigravityTokenIsReal,
  buildAntigravitySessionExec,
  buildAntigravityLoginRunArgv,
  antigravitySessionHostEnv,
  buildAntigravityLoginScript,
  buildAntigravityMounts,
  buildAntigravitySeedIfMissingScript,
  antigravityOnboardingSource,
  stageAntigravityCredentialsForUpload,
  stageAntigravityOnboardingForUpload,
  stageAntigravityStaticForUpload,
} from '../src/index.js';
import { antigravityApiKeyUsable, antigravityRuntime } from '../src/cli/index.js';
import { withRemoteControl } from '../src/cli/runtime.js';
import { antigravityAccountIdentity } from '../src/cli/account-identity.js';
import { readDockerTakeoverUrl, takeoverUrlIn } from '../src/remote-control.js';
import { AGY_RESUME_PROBE } from '../src/cli/runtime.js';
import {
  antigravityHistoryModule,
  antigravityLineRecords,
  userPromptText,
} from '../src/history.js';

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

  it('has named Google logins, signed in from a terminal, and no model-auth source', () => {
    expect(spec.accountKinds).toEqual(['login']);
    expect(spec.accountLoginFromTerminal).toBe(true);
    expect(antigravityRuntime.supportsAccountLogin).toBe(true);
    expect(spec.modelAuth).toBeUndefined();
    expect(spec.credential?.borrowable).toBe(false);
  });

  it('keeps the host API key out of a box on a named Google login', async () => {
    expect(accountSuppressKeys(spec)).toEqual(['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL']);
    const saved = process.env['GEMINI_API_KEY'];
    process.env['GEMINI_API_KEY'] = 'host-key';
    try {
      // Cloud: the sandbox's create env (what the provider's console shows).
      expect(await buildCloudAgentEnv(['antigravity'], { antigravity: 'work' })).not.toHaveProperty(
        'GEMINI_API_KEY',
      );
      expect(await buildCloudAgentEnv(['antigravity'], {})).toHaveProperty(
        'GEMINI_API_KEY',
        'host-key',
      );
    } finally {
      if (saved === undefined) delete process.env['GEMINI_API_KEY'];
      else process.env['GEMINI_API_KEY'] = saved;
    }
    // Docker: the session start's env, through the box's account policy.
    const forwardFor =
      (account: string | undefined) =>
      async (agent: string, container: string, forwarded: Record<string, string>) => {
        const policy = await sessionAccountPolicy(agent, container, () =>
          Promise.resolve({
            version: 1 as const,
            boxes: [
              {
                container,
                ...(account ? { accounts: { antigravity: account } } : {}),
              },
            ],
          } as never),
        );
        return applyAccountEnv(forwarded, policy);
      };
    const host = { GEMINI_API_KEY: 'host-key', PATH: '/bin' };
    expect(await antigravitySessionHostEnv('c1', host, forwardFor('work'))).toEqual({
      PATH: '/bin',
    });
    expect(await antigravitySessionHostEnv('c1', host, forwardFor(undefined))).toEqual(host);
  });

  it("reads a login's Google address for the account list", () => {
    const parse = antigravityAccountIdentity.parse;
    expect(
      parse({ [TOKEN_REL]: JSON.stringify({ token: {}, id_token_email: 'a@example.com' }) }),
    ).toEqual({ email: 'a@example.com' });
    expect(parse({ [TOKEN_REL]: '{}' })).toBeUndefined();
    expect(parse({ [TOKEN_REL]: null })).toBeUndefined();
    expect(antigravityAccountIdentity.files).toEqual([TOKEN_REL]);
  });

  it("never lends its login as another agent's model auth", () => {
    expect(spec.credential?.borrowable).toBe(false);
    const borrower = {
      ...resolveAgentSpec('pi'),
      modelAuth: { sources: [{ kind: 'agent' as const, agent: 'antigravity', label: 'agy' }] },
    };
    expect(() => resolveModelAuthSources(borrower, ['antigravity'])).toThrow(
      /does not lend its login/,
    );
    // The same refusal at `agentbox agent add`, for an alias too.
    const plugin = {
      ...borrower,
      id: 'borrower',
      aliases: [],
      modelAuth: { sources: [{ kind: 'agent', agent: 'agy', label: 'agy' }] },
    };
    expect(agentSpecProblem(plugin)).toMatch(/cannot borrow the antigravity login/);
  });

  it('pins the version through the agent setting and records it', () => {
    const v = spec.settings?.find((x) => x.key === 'version');
    expect(v).toMatchObject({ default: 'latest', affectsBake: true });
    const recipe = spec.install!.recipe;
    const script = recipe.kind === 'exec' ? recipe.script : '';
    expect(script).toContain('AGENTBOX_AGENT_SETTING_VERSION');
    expect(script).toContain('/usr/local/share/agentbox/agy-version');
    // A failed download never leaves the ~470 MB temp dir behind.
    expect(script.indexOf('trap')).toBeLessThan(script.indexOf('curl'));
  });

  it('refuses an unattended start until the user finished the first-run screens', async () => {
    const req = spec.unattendedStartRequires!;
    expect(req.path).toBe('/home/vscode/.gemini/antigravity-cli/cache/onboarding.json');
    await expect(assertUnattendedStartReady(spec, 'b1', () => Promise.resolve(1))).rejects.toThrow(
      UnattendedStartError,
    );
    await expect(assertUnattendedStartReady(spec, 'b1', () => Promise.resolve(1))).rejects.toThrow(
      'agentbox antigravity attach b1',
    );
    await expect(
      assertUnattendedStartReady(spec, 'b1', () => Promise.resolve(0)),
    ).resolves.toBeUndefined();
  });

  it('never syncs the token, the onboarding cache or a Gemini CLI login', () => {
    const cli = spec.staticPaths.find((p) => p.hostHomeRel.join('/') === '.gemini/antigravity-cli');
    // An allowlist, everything else out; the token glob named as well.
    expect(cli?.include).toContain('/settings.json');
    expect(cli?.exclude).toEqual([
      'antigravity-oauth-token-unified*',
      'jetski-standalone-oauth-token-unified*',
      '/antigravity/',
      '*',
    ]);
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

describe('antigravity static stager', () => {
  it("ships only the user's config from antigravity-cli, never agy's state", async () => {
    const home = await tmp();
    const cli = join(home, '.gemini', 'antigravity-cli');
    const keep = [
      'settings.json',
      'keybindings.json',
      'hooks.json',
      'AGENTS.md',
      'skills/s/SKILL.md',
    ];
    const drop = [
      'mcp_config.json',
      'antigravity-oauth-token-unified',
      'antigravity-oauth-token-unified-session',
      'antigravity-oauth-token-unified.tmp123',
      'jetbox_summaries_proto.pb',
      'jetski_state.pbtxt',
      'history.jsonl',
      'last_check.timestamp',
      'installation_id',
      'conversation_summaries.db',
      'cache/onboarding.json',
      'annotations/a',
      'implicit/i',
      'daemon/d',
      'updater/u',
      'media_cas/m',
      'brain/x/transcript.jsonl',
      'conversations/c',
      'log/cli.log',
    ];
    for (const rel of [...keep, ...drop]) {
      await mkdir(dirname(join(cli, rel)), { recursive: true });
      await writeFile(join(cli, rel), '{}');
    }
    await mkdir(join(home, '.gemini', 'config'), { recursive: true });
    await writeFile(join(home, '.gemini', 'config', 'mcp_config.json'), '{}');
    // A user skill that happens to be named like the app's dir still ships.
    await mkdir(join(home, '.gemini', 'config', 'skills', 'antigravity'), { recursive: true });
    await writeFile(join(home, '.gemini', 'config', 'skills', 'antigravity', 'SKILL.md'), 'x');
    // What the Antigravity app installs over SSH, its own login included.
    const app = [
      '.gemini/jetski-standalone-oauth-token-unified',
      '.gemini/jetski-standalone-oauth-token-unified-session',
      '.gemini/antigravity/brain/b',
      '.gemini/antigravity/antigravity_state.pbtxt',
      '.gemini/config/jetski-standalone-oauth-token-unified',
      '.gemini/config/antigravity/x',
      '.gemini/antigravity-cli/jetski-standalone-oauth-token-unified',
      '.antigravity-hub-server/bin/s',
    ];
    for (const rel of app) {
      await mkdir(dirname(join(home, rel)), { recursive: true });
      await writeFile(join(home, rel), '{}');
    }
    for (const target of ['snapshot', 'volume'] as const) {
      const staged = await stageAntigravityStaticForUpload({ hostHome: home, target });
      try {
        const out = await tmp();
        execFileSync('tar', ['-xzf', staged.tarballPath!, '-C', out]);
        const listed = execFileSync('find', ['.', '-type', 'f'], { cwd: out })
          .toString()
          .split('\n')
          .filter(Boolean)
          .map((f) => f.replace(/^\.\//, ''))
          .sort();
        expect(listed).toEqual(
          [
            ...keep.map((k) => `antigravity-cli/${k}`),
            'config/mcp_config.json',
            'config/skills/antigravity/SKILL.md',
          ].sort(),
        );
      } finally {
        await staged.cleanup();
      }
    }
  });

  it("never ships the host's MCP servers, and ships the AgentBox entries", async () => {
    const home = await tmp();
    const config = join(home, '.gemini', 'config');
    await mkdir(config, { recursive: true });
    await writeFile(
      join(config, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          linear: {
            serverUrl: 'https://mcp.linear.app/sse',
            headers: { Authorization: 'Bearer SECRET-1' },
          },
          local: { command: 'npx', args: ['x'], env: { API_KEY: 'SECRET-2' } },
        },
        other: true,
      }),
    );
    await writeFile(join(config, 'skills.json'), JSON.stringify({ entries: [{ path: '~/mine' }] }));
    const staged = await stageAntigravityStaticForUpload({ hostHome: home });
    try {
      const out = await tmp();
      execFileSync('tar', ['-xzf', staged.tarballPath!, '-C', out]);
      const mcp = await readFile(join(out, 'config', 'mcp_config.json'), 'utf8');
      expect(mcp).not.toContain('SECRET');
      expect(JSON.parse(mcp)).toEqual({
        other: true,
        mcpServers: {
          agentbox: { type: 'stdio', command: 'agentbox-ctl', args: ['mcp'] },
          servers: { type: 'stdio', command: 'agentbox-ctl', args: ['mcp', 'servers'] },
        },
      });
      expect(JSON.parse(await readFile(join(out, 'config', 'skills.json'), 'utf8'))).toEqual({
        entries: [{ path: '~/mine' }, { path: BOX_SKILLS_LIBRARY_DIR }],
      });
    } finally {
      await staged.cleanup();
    }
  });

  it('replaces an MCP config that does not parse, with a warning', async () => {
    const home = await tmp();
    const config = join(home, '.gemini', 'config');
    await mkdir(config, { recursive: true });
    await writeFile(
      join(config, 'mcp_config.json'),
      '{"mcpServers": {"x": {"env": {"K": "SECRET-3"',
    );
    const staged = await stageAntigravityStaticForUpload({ hostHome: home });
    try {
      const out = await tmp();
      execFileSync('tar', ['-xzf', staged.tarballPath!, '-C', out]);
      expect(await readFile(join(out, 'config', 'mcp_config.json'), 'utf8')).not.toContain(
        'SECRET',
      );
      expect(staged.warnings.join('\n')).toMatch(/mcp_config\.json does not parse/);
    } finally {
      await staged.cleanup();
    }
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

  it("carries the user's own finished onboarding, never a made-up one", async () => {
    const home = await tmp();
    await mkdir(join(home, '.agentbox'), { recursive: true });
    await writeFile(join(home, '.agentbox', 'antigravity-credentials.json'), REAL_TOKEN);
    const ONB = 'antigravity-cli/cache/onboarding.json';
    const stageAndList = async (): Promise<boolean> => {
      const staged = await stageAntigravityCredentialsForUpload({ hostHome: home });
      try {
        const out = await tmp();
        execFileSync('tar', ['-xzf', staged.tarballPath!, '-C', out]);
        return stat(join(out, ONB)).then(
          () => true,
          () => false,
        );
      } finally {
        await staged.cleanup();
      }
    };
    expect(await stageAndList()).toBe(false);
    await writeFile(
      join(home, '.agentbox', 'antigravity-onboarding.json'),
      '{"onboardingComplete":false}',
    );
    expect(await stageAndList()).toBe(false);
    await writeFile(
      join(home, '.agentbox', 'antigravity-onboarding.json'),
      '{"onboardingComplete":true}',
    );
    expect(await stageAndList()).toBe(true);
  });

  it("stages a named account's own token with its marker and the onboarding file", async () => {
    const home = await tmp();
    await mkdir(join(home, '.agentbox'), { recursive: true });
    await writeFile(join(home, '.agentbox', 'antigravity-credentials.json'), REAL_TOKEN);
    await writeFile(
      join(home, '.agentbox', 'antigravity-onboarding.json'),
      '{"onboardingComplete":true}',
    );
    const secretPath = join(home, 'work.json');
    const acct = JSON.stringify({ token: { refresh_token: 'acct' }, id_token_email: 'w@x' });
    await writeFile(secretPath, acct);
    const staged = await stageAntigravityCredentialsForUpload({ hostHome: home, secretPath });
    try {
      const out = await tmp();
      execFileSync('tar', ['-xzf', staged.tarballPath!, '-C', out]);
      expect(await readFile(join(out, TOKEN_REL), 'utf8')).toBe(acct);
      expect(existsSync(join(out, `${TOKEN_REL}-session`))).toBe(true);
      expect(existsSync(join(out, 'antigravity-cli/cache/onboarding.json'))).toBe(true);
    } finally {
      await staged.cleanup();
    }
  });

  it('stages nothing without a real login, else only the onboarding file', async () => {
    const home = await tmp();
    const staged = await stageAntigravityCredentialsForUpload({ hostHome: home });
    expect(staged.tarballPath).toBeNull();
    await mkdir(join(home, '.agentbox'), { recursive: true });
    await writeFile(
      join(home, '.agentbox', 'antigravity-onboarding.json'),
      '{"onboardingComplete":true}',
    );
    const onb = await stageAntigravityCredentialsForUpload({ hostHome: home });
    try {
      const out = await tmp();
      execFileSync('tar', ['-xzf', onb.tarballPath!, '-C', out]);
      expect(existsSync(join(out, 'antigravity-cli/cache/onboarding.json'))).toBe(true);
      expect(existsSync(join(out, TOKEN_REL))).toBe(false);
    } finally {
      await onb.cleanup();
    }
  });
});

describe('antigravity onboarding seed', () => {
  const ONB = 'antigravity-cli/cache/onboarding.json';
  const done = '{"onboardingComplete":true}';

  it("takes the backup first, then a Linux host's own file, never a macOS one", async () => {
    const home = await tmp();
    expect(await antigravityOnboardingSource({ hostHome: home, platform: 'linux' })).toBeNull();
    await mkdir(join(home, '.gemini', 'antigravity-cli', 'cache'), { recursive: true });
    await writeFile(join(home, '.gemini', ONB), '{"onboardingComplete":false}');
    expect(await antigravityOnboardingSource({ hostHome: home, platform: 'linux' })).toBeNull();
    await writeFile(join(home, '.gemini', ONB), done);
    expect(await antigravityOnboardingSource({ hostHome: home, platform: 'linux' })).toBe(
      join(home, '.gemini', ONB),
    );
    expect(await antigravityOnboardingSource({ hostHome: home, platform: 'darwin' })).toBeNull();
    await mkdir(join(home, '.agentbox'), { recursive: true });
    await writeFile(join(home, '.agentbox', 'antigravity-onboarding.json'), done);
    expect(await antigravityOnboardingSource({ hostHome: home, platform: 'darwin' })).toBe(
      join(home, '.agentbox', 'antigravity-onboarding.json'),
    );
  });

  it('stages the file alone, without a token, and nothing when there is none', async () => {
    const home = await tmp();
    expect(
      (await stageAntigravityOnboardingForUpload({ hostHome: home, platform: 'linux' }))
        .tarballPath,
    ).toBeNull();
    await mkdir(join(home, '.gemini', 'antigravity-cli', 'cache'), { recursive: true });
    await writeFile(join(home, '.gemini', ONB), done);
    const staged = await stageAntigravityOnboardingForUpload({ hostHome: home, platform: 'linux' });
    try {
      const out = await tmp();
      execFileSync('tar', ['-xzf', staged.tarballPath!, '-C', out]);
      expect(await readFile(join(out, ONB), 'utf8')).toBe(done);
      expect(existsSync(join(out, TOKEN_REL))).toBe(false);
    } finally {
      await staged.cleanup();
    }
  });

  it('fills in what the volume lacks and never replaces a file it has', async () => {
    const home = await tmp();
    await mkdir(join(home, '.agentbox'), { recursive: true });
    await writeFile(join(home, '.agentbox', 'antigravity-credentials.json'), REAL_TOKEN);
    await writeFile(join(home, '.agentbox', 'antigravity-onboarding.json'), done);
    const staged = await stageAntigravityCredentialsForUpload({ hostHome: home });
    const dst = await tmp();
    await mkdir(join(dst, 'antigravity-cli'), { recursive: true });
    await writeFile(join(dst, TOKEN_REL), 'the volume login');
    try {
      // The real script, run against a temp dir instead of the mounted volume.
      const script = buildAntigravitySeedIfMissingScript()
        .replaceAll('/dst', dst)
        .replace(/chown .*$/, 'true');
      execFileSync('sh', ['-c', script], { input: await readFile(staged.tarballPath!) });
      expect(await readFile(join(dst, TOKEN_REL), 'utf8')).toBe('the volume login');
      expect(await readFile(join(dst, ONB), 'utf8')).toBe(done);
    } finally {
      await staged.cleanup();
    }
  });
});

describe('antigravity remote control', () => {
  it('finds the takeover URL only on the line agy prints it on (measured, 1.6.0)', () => {
    const url = 'https://antigravity.google.com/r/0c1d2e3f-aaaa-bbbb-cccc-1234567890ab-v2';
    const screen = `  ⎿  Remote control on for this session.\n     Hostname: agentbox-calm-otter\n     Open ${url} on another device to take over.\n`;
    expect(takeoverUrlIn(screen)).toBe(url);
    expect(takeoverUrlIn('> \n')).toBeNull();
    // A link the agent printed from a file or page is not it.
    const other = 'https://antigravity.google.com/r/ffffffff-0000-0000-0000-000000000000-v2';
    expect(takeoverUrlIn(`${screen}\n README: see ${other}\n`)).toBe(url);
  });

  it('gives up on the takeover URL at the deadline even when docker exec hangs', async () => {
    const bin = await tmp();
    // `exec` so the timeout's kill reaches the sleeping process itself.
    await writeFile(join(bin, 'docker'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
    const path = process.env['PATH'];
    process.env['PATH'] = `${bin}:${path ?? ''}`;
    try {
      const t0 = Date.now();
      await expect(
        readDockerTakeoverUrl('c', 's', { timeoutMs: 1_500, intervalMs: 50 }),
      ).resolves.toBeNull();
      expect(Date.now() - t0).toBeLessThan(5_000);
    } finally {
      process.env['PATH'] = path;
    }
  });

  it('adds --remote-control once, only when antigravity.remoteControl is on', () => {
    const on = { antigravity: { sessionName: 'a', remoteControl: true } } as unknown as Parameters<
      typeof withRemoteControl
    >[1];
    const off = { antigravity: { sessionName: 'a' } } as unknown as Parameters<
      typeof withRemoteControl
    >[1];
    expect(withRemoteControl(['-r', 'x'], on)).toEqual(['--remote-control', '-r', 'x']);
    expect(withRemoteControl(['--remote-control'], on)).toEqual(['--remote-control']);
    expect(withRemoteControl(['-r', 'x'], off)).toEqual(['-r', 'x']);
    // What a queued `-i` run carries in its argv (the worker has no flag to replay).
    expect(antigravityRuntime.settingLaunchArgs!(on as never)).toEqual(['--remote-control']);
    expect(antigravityRuntime.settingLaunchArgs!(off as never)).toEqual([]);
    // The flag maps to the setting for this run, through the runtime's overrides.
    expect(antigravityRuntime.cliOverrides({ agentOptions: { remoteControl: true } })).toEqual({
      antigravity: { remoteControl: true },
    });
    expect(antigravityRuntime.skipPermissions!.apply([], on as never)).toContain(
      '--remote-control',
    );
  });
});

describe('antigravity docker surface', () => {
  it('keeps the API key off the docker exec argv', () => {
    const secret = 'sk-secret-value';
    const exec = buildAntigravitySessionExec({
      container: 'c',
      sessionName: 'antigravity',
      agyArgs: [],
      hostEnv: { GEMINI_API_KEY: secret, TERM: 'xterm' },
    });
    expect(exec.argv.join('\n')).not.toContain(secret);
    expect(exec.env).toEqual({ GEMINI_API_KEY: secret });
    // Passed by name to docker, then to the session through a box-local file.
    expect(exec.argv).toContain('GEMINI_API_KEY');
  });

  it('never puts a forwarded value on an argv in the box, tmux included', async () => {
    const secret = 'sk-secret-value-2';
    const exec = buildAntigravitySessionExec({
      container: 'c',
      sessionName: 'antigravity',
      agyArgs: [],
      hostEnv: { GEMINI_API_KEY: secret, TERM: 'xterm' },
    });
    // Run the in-box part (after `docker exec ... c`) with a fake tmux that
    // records its argv, the launch dir moved into a temp dir.
    const t = await tmp();
    const bin = join(t, 'bin');
    await mkdir(bin);
    await writeFile(
      join(bin, 'tmux'),
      `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > ${t}/tmux-argv\n`,
      {
        mode: 0o755,
      },
    );
    const at = exec.argv.indexOf('sh');
    const realDir = exec.argv[at + 4]!;
    const dir = join(t, 'launch');
    const inBox = exec.argv.slice(at).map((a) => a.split(realDir).join(dir));
    execFileSync(inBox[0]!, inBox.slice(1), {
      env: { PATH: `${bin}:/usr/bin:/bin`, ...exec.env },
    });
    const tmuxArgv = await readFile(join(t, 'tmux-argv'), 'utf8');
    expect(tmuxArgv).not.toContain(secret);
    expect(tmuxArgv.split('\n')[0]).toBe('new-session');
    const file = join(dir, 'GEMINI_API_KEY');
    expect(await readFile(file, 'utf8')).toBe(secret);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    // The session command exports it and deletes the file.
    const cmd = inBox.find((a) => a.includes('exec agy'))!;
    const reader = cmd.slice(0, cmd.indexOf('exec agy'));
    const out = execFileSync('sh', ['-c', `${reader}printf %s "$GEMINI_API_KEY"`], {
      env: { PATH: '/usr/bin:/bin' },
    }).toString();
    expect(out).toBe(secret);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(dir)).toBe(false);
  });

  it('gives every launch its own key dir', () => {
    const build = () =>
      buildAntigravitySessionExec({
        container: 'c',
        sessionName: 'antigravity',
        agyArgs: [],
        hostEnv: { GEMINI_API_KEY: 'k', TERM: 'xterm' },
      });
    const dirOf = (e: { argv: string[] }) => e.argv[e.argv.indexOf('sh') + 4]!;
    expect(dirOf(build())).not.toBe(dirOf(build()));
    expect(dirOf(build())).toMatch(/launch-env\/antigravity-[0-9a-f]{16}$/);
  });

  it('removes the key file when tmux refuses the session', async () => {
    const exec = buildAntigravitySessionExec({
      container: 'c',
      sessionName: 'antigravity',
      agyArgs: [],
      hostEnv: { GEMINI_API_KEY: 'sk-x', TERM: 'xterm' },
    });
    const t = await tmp();
    const bin = join(t, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'tmux'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const at = exec.argv.indexOf('sh');
    const realDir = exec.argv[at + 4]!;
    const dir = join(t, 'launch');
    const inBox = exec.argv.slice(at).map((a) => a.split(realDir).join(dir));
    expect(() =>
      execFileSync(inBox[0]!, inBox.slice(1), {
        env: { PATH: `${bin}:/usr/bin:/bin`, ...exec.env },
      }),
    ).toThrow();
    expect(existsSync(dir)).toBe(false);
  });

  it('counts an API key only when settings.json selects the gemini provider', async () => {
    const home = await tmp();
    const env = { GEMINI_API_KEY: 'k' };
    expect(await antigravityApiKeyUsable(env, home)).toBe(false);
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    const settings = join(home, '.gemini', 'antigravity-cli', 'settings.json');
    await writeFile(settings, '{"modelProvider":"vertex"}');
    expect(await antigravityApiKeyUsable(env, home)).toBe(false);
    await writeFile(settings, '{"modelProvider":"gemini"}');
    expect(await antigravityApiKeyUsable(env, home)).toBe(true);
    expect(await antigravityApiKeyUsable({}, home)).toBe(false);
  });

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

describe('antigravity install and pull', () => {
  it('creates the empty box-instructions file the shared AGENTS.md include names', () => {
    expect(spec.install?.postInstall).toContain(
      'install -m 0644 /dev/null /etc/agentbox/antigravity-box-instructions.md',
    );
  });

  it("never pulls the box's MCP config onto the host", () => {
    const names = (spec.pull?.items ?? []).flatMap((i) => i.names.map((n) => `${i.group}/${n}`));
    expect(names).not.toContain('config/mcp_config.json');
  });
});

describe('antigravity pull labels', () => {
  it('resolves both groups under ~/.gemini', async () => {
    const { antigravityStagedItems } = await import('../src/index.js');
    expect(
      antigravityStagedItems(['settings.json', 'config/hooks.json']).map((i) => i.rel),
    ).toEqual(['antigravity-cli/settings.json', 'config/hooks.json']);
  });

  it('never pulls anything of the Antigravity app', () => {
    const names = (spec.pull?.items ?? []).flatMap((i) => i.names.map((n) => `${i.group}/${n}`));
    expect(names.join(' ')).not.toMatch(/jetski|antigravity\//);
  });
});

describe('antigravity cloud launcher', () => {
  it('execs the registry binary, not the agent id', async () => {
    const { buildCloudAttachInnerCommand } = await import('@agentbox/sandbox-cloud');
    expect(buildCloudAttachInnerCommand('antigravity', [])).toMatch(/exec agy /);
    expect(buildCloudAttachInnerCommand('antigravity', ['-c'])).toMatch(/exec agy "/);
  });
});

describe('antigravity live status', () => {
  it('reports through the seeded title command', () => {
    const flags = agentLaunchFlags(spec);
    const settings = JSON.parse(flags[1]!) as { title?: { command?: string } };
    expect(settings.title?.command).toBe(
      'node /home/vscode/.gemini/antigravity-cli/agentbox-state.cjs',
    );
    expect(spec.caps.activitySource).toEqual(['plugin']);
    expect(spec.seeds).toEqual([
      expect.objectContaining({
        bakedPath: '/usr/local/share/agentbox/antigravity-agentbox-state.cjs',
        destRel: 'antigravity-cli/agentbox-state.cjs',
        sharedAsset: 'antigravity-agentbox-state.cjs',
      }),
    ]);
  });
});

describe('antigravity resume', () => {
  const resume = (out: string) => antigravityRuntime.resume!.resumeArgs(() => Promise.resolve(out));

  it("resumes the box's own recorded conversation by id", async () => {
    expect(await resume('r:1ef62ee7-533d-4027-9642-1b8afad1fdb4')).toEqual([
      '-r',
      '1ef62ee7-533d-4027-9642-1b8afad1fdb4',
    ]);
  });

  it('continues the latest only off the shared volume, and refuses a junk id', async () => {
    expect(await resume('c')).toEqual(['-c']);
    expect(await resume('')).toBeNull();
    expect(await resume('r:--help')).toBeNull();
  });

  it('probes the pointer, the transcript and the shared-volume marker', () => {
    expect(AGY_RESUME_PROBE).toContain('.local/state/agentbox/antigravity-session');
    expect(AGY_RESUME_PROBE).toContain('.system_generated/logs/transcript.jsonl');
    expect(AGY_RESUME_PROBE).toContain('.agentbox-shared-volume');
  });
});

describe('antigravity history', () => {
  const PATH =
    'antigravity-cli/brain/1ef62ee7-533d-4027-9642-1b8afad1fdb4/.system_generated/logs/transcript.jsonl';
  const lines = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-17T17:50:47Z',
      content: 'List the files',
    },
    {
      step_index: 1,
      source: 'SYSTEM',
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-17T17:50:48Z',
      error:
        'API error (attempt 1): transport error (Unavailable, HTTP 503): No capacity available',
      error_code: 503,
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T17:50:59Z',
      model: 'gemini-x',
      input_tokens: 2277,
      cache_read_tokens: 9592,
      output_tokens: 58,
      tool_calls: [
        {
          name: 'run_command',
          args: { CommandLine: '"ls -la ."', toolSummary: '"List directory contents"' },
        },
      ],
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-17T17:51:01Z',
      exit_code: 0,
      content: 'total 0',
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-17T17:51:16Z',
      model: 'gemini-x',
      input_tokens: 11548,
      cache_read_tokens: 0,
      output_tokens: 96,
      content: 'done',
    },
  ];
  const bytes = new TextEncoder().encode(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  it('takes the session id from the brain dir', () => {
    expect(antigravityHistoryModule.identify(bytes, PATH)).toEqual({
      sessionId: '1ef62ee7-533d-4027-9642-1b8afad1fdb4',
    });
    expect(antigravityHistoryModule.identify(bytes, 'antigravity-cli/history.jsonl')).toBeNull();
  });

  it('projects turns, tools, usage and a retried API error', () => {
    const { records } = antigravityHistoryModule.parse({ path: PATH, offset: 0, bytes }, {});
    const kinds = records.map((r) => r.kind);
    expect(kinds).toEqual([
      'turn',
      'api-error',
      'meta',
      'usage',
      'tool',
      'activity',
      'usage',
      'turn',
      'activity',
    ]);
    expect(records[0]).toMatchObject({ role: 'user', text: 'List the files' });
    expect(records[1]).toMatchObject({ status: 503, fatal: false });
    expect(records[3]).toMatchObject({
      messageId: 'step-2',
      model: 'gemini-x',
      inputTokens: 2277,
      cacheReadTokens: 9592,
      outputTokens: 58,
    });
    expect(records[4]).toMatchObject({ name: 'run_command' });
    expect(records[5]).toMatchObject({ text: expect.stringContaining('ls') });
    expect(records[7]).toMatchObject({ role: 'assistant', text: 'done' });
  });

  it('makes the attempt agy gives up after fatal, an earlier one (an Esc) a retry', () => {
    const enc = (ls: object[]): Uint8Array =>
      new TextEncoder().encode(ls.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const attempt = (n: number): object => ({
      step_index: n,
      type: 'ERROR_MESSAGE',
      error: `API error (attempt ${String(n)}): proxyconnect tcp: connection refused`,
      error_code: 2,
    });
    const prompt = { step_index: 0, type: 'USER_INPUT', content: 'hi' };
    const fatal = (ls: object[]): boolean[] =>
      antigravityHistoryModule
        .parse({ path: PATH, offset: 0, bytes: enc(ls) }, {})
        .records.filter((r) => r.kind === 'api-error')
        .map((r) => r.fatal);
    // Gave up: attempts 1-8 (measured).
    expect(fatal([prompt, ...[1, 2, 3, 4, 5, 6, 7, 8].map(attempt)])).toEqual([
      ...Array<boolean>(7).fill(false),
      true,
    ]);
    // Esc during the retries, then a new prompt.
    expect(fatal([prompt, attempt(1), attempt(2), prompt])).toEqual([false, false]);
    // Not retried at all.
    expect(fatal([prompt, { step_index: 1, type: 'ERROR_MESSAGE', error: 'boom' }])).toEqual([
      true,
    ]);
  });

  it('keeps a prompt without the wrapper as is', () => {
    expect(userPromptText('plain prompt ')).toBe('plain prompt');
    expect(userPromptText(42)).toBe('');
  });

  it('keeps a pasted </USER_REQUEST> inside the prompt', () => {
    const meta = '\n<ADDITIONAL_METADATA>\nThe current local time is: x.\n</ADDITIONAL_METADATA>';
    const settings = '\n<USER_SETTINGS_CHANGE>\nchanged\n</USER_SETTINGS_CHANGE>';
    expect(
      userPromptText(
        `<USER_REQUEST>\nwhy does </USER_REQUEST> appear here?\n</USER_REQUEST>${meta}${settings}`,
      ),
    ).toBe('why does </USER_REQUEST> appear here?');
    // A pasted tag followed by more of the prompt, then agy's own close.
    expect(
      userPromptText(
        `<USER_REQUEST>\na </USER_REQUEST>\n<ADDITIONAL_METADATA>fake</ADDITIONAL_METADATA> b\n</USER_REQUEST>${meta}`,
      ),
    ).toBe('a </USER_REQUEST>\n<ADDITIONAL_METADATA>fake</ADDITIONAL_METADATA> b');
    expect(userPromptText('<USER_REQUEST>\nonly the request\n</USER_REQUEST>')).toBe(
      'only the request',
    );
  });

  it('accepts agy blocks before the request and new block names after it', () => {
    expect(
      userPromptText(
        '<EPHEMERAL_MESSAGE>\nnote\n</EPHEMERAL_MESSAGE>\n<USER_REQUEST>\nhi\n</USER_REQUEST>\n<SOME_NEW_BLOCK>\nx\n</SOME_NEW_BLOCK>',
      ),
    ).toBe('hi');
  });

  it("keeps the whole content when it does not follow agy's layout", () => {
    expect(userPromptText('see <USER_REQUEST>x</USER_REQUEST> here')).toBe(
      'see <USER_REQUEST>x</USER_REQUEST> here',
    );
    expect(userPromptText('<USER_REQUEST>\nno close')).toBe('<USER_REQUEST>\nno close');
    expect(userPromptText('<USER_REQUEST>x</USER_REQUEST> trailing words')).toBe(
      '<USER_REQUEST>x</USER_REQUEST> trailing words',
    );
  });

  it('keys usage by step, or by byte offset without one', () => {
    const line = { type: 'PLANNER_RESPONSE', model: 'm', input_tokens: 1, output_tokens: 1 };
    const a = antigravityLineRecords(line, 100, {}).find((r) => r.kind === 'usage');
    const b = antigravityLineRecords({ ...line, step_index: 7 }, 200, {}).find(
      (r) => r.kind === 'usage',
    );
    expect(a).toMatchObject({ messageId: 'at-100' });
    expect(b).toMatchObject({ messageId: 'step-7' });
  });

  it('declares the transcript on the registry row', () => {
    expect(spec.history?.transcripts).toEqual([
      expect.objectContaining({
        root: 'antigravity-cli/brain',
        format: 'jsonl',
        mode: 'append',
        sessionFiles: [
          '<sessionId>/.system_generated/logs/transcript.jsonl',
          '<sessionId>/.system_generated/agentbox-title.jsonl',
        ],
      }),
    ]);
  });

  it("makes agy's generated title, from the title command's sidecar, the session's title", () => {
    const side =
      'antigravity-cli/brain/1ef62ee7-533d-4027-9642-1b8afad1fdb4/.system_generated/agentbox-title.jsonl';
    expect(antigravityHistoryModule.identify(new Uint8Array(), side)).toEqual({
      sessionId: '1ef62ee7-533d-4027-9642-1b8afad1fdb4',
    });
    const text =
      JSON.stringify({
        type: 'AGENTBOX_TITLE',
        title: 'Fix the login bug',
        created_at: '2026-12-17T10:00:00Z',
      }) +
      '\n' +
      JSON.stringify({ type: 'AGENTBOX_TITLE', title: '' }) +
      '\n';
    const { records } = antigravityHistoryModule.parse(
      { path: side, offset: 0, bytes: new TextEncoder().encode(text) },
      {},
    );
    expect(records).toEqual([
      { kind: 'meta', title: 'Fix the login bug', ts: '2026-12-17T10:00:00Z', at: 0 },
    ]);
  });
});
