import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CloudBackend,
  CloudExecResult,
  CloudFileEntry,
  CloudHandle,
  CloudPreviewUrl,
  CloudState,
} from '@agentbox/core';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { readFile, stat } from 'node:fs/promises';
import {
  AGENT_SYNC_SPECS,
  pathExists,
  emptyResult,
  stageSingleFileTarball,
} from '@agentbox/sandbox-core';
/**
 * The per-agent stagers live in their agent packages now, and this package
 * CANNOT import one — that is the cycle the whole layering avoids (an agent
 * package depends on `sandbox-cloud`). So the modules registered below stage
 * with `sandbox-core`'s own primitives instead.
 *
 * That is not a weaker test: what is under test here is the SEEDING path —
 * upload, extract, marker, ownership — which needs a real tarball, not claude's
 * particular hook filtering. Each agent's own staging is tested in its package.
 */
import {
  ensureAgentVolumesForCloud,
  extractCloudAgentCredentials,
  seedAgentVolumesIfFresh,
} from '../src/sync/agent-credentials.js';
import { registerAgentCloudModule } from '../src/sync/agent-cloud-module.js';
import { requireAgentCredential } from '@agentbox/core';

interface ExecCall {
  cmd: string;
  user?: string;
}

interface UploadCall {
  localPath: string;
  remotePath: string;
}

function makeMockBackend(opts: {
  /** Seed-marker paths that the mock pretends already exist. */
  existingMarkers?: Set<string>;
  /** Volume ids returned from ensureVolume, keyed by name. */
  volumeIds?: Map<string, string>;
}): {
  backend: CloudBackend;
  execCalls: ExecCall[];
  uploadCalls: UploadCall[];
  destroyed: boolean;
} {
  const existing = opts.existingMarkers ?? new Set<string>();
  const ids = opts.volumeIds ?? new Map<string, string>();
  const execCalls: ExecCall[] = [];
  const uploadCalls: UploadCall[] = [];
  const state = { destroyed: false };

  const backend: CloudBackend = {
    name: 'mock',
    async provision(): Promise<CloudHandle> {
      return { sandboxId: 'mock-sandbox' };
    },
    async get(): Promise<CloudHandle | null> {
      return { sandboxId: 'mock-sandbox' };
    },
    async start(): Promise<void> {},
    async stop(): Promise<void> {},
    async pause(): Promise<void> {},
    async resume(): Promise<void> {},
    async destroy(): Promise<void> {
      state.destroyed = true;
    },
    async state(): Promise<CloudState> {
      return 'running';
    },
    async exec(_h, cmd: string, opts?: { user?: string }): Promise<CloudExecResult> {
      execCalls.push({ cmd, ...(opts?.user !== undefined ? { user: opts.user } : {}) });
      const m = /^test -f (.+\/\.agentbox-seeded-at)$/.exec(cmd);
      if (m) {
        return existing.has(m[1]!)
          ? { exitCode: 0, stdout: '', stderr: '' }
          : { exitCode: 1, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    async uploadFile(_h, localPath: string, remotePath: string): Promise<void> {
      uploadCalls.push({ localPath, remotePath });
    },
    async downloadFile(): Promise<void> {},
    async listFiles(): Promise<CloudFileEntry[]> {
      return [];
    },
    async previewUrl(): Promise<CloudPreviewUrl> {
      return { url: 'https://mock/' };
    },
    async ensureVolume(name: string): Promise<{ volumeId: string }> {
      return { volumeId: ids.get(name) ?? `mock-${name}` };
    },
  };

  return {
    backend,
    execCalls,
    uploadCalls,
    get destroyed() {
      return state.destroyed;
    },
  } as never;
}

/**
 * Every agent the registry has a static path for. The credential table used to
 * be a hardcoded three, which meant a fourth agent got no mounts at all.
 */
const EXPECTED_AGENTS = AGENT_SYNC_SPECS.filter((a) => a.staticPaths[0]?.boxDir).map((a) => a.id);
/**
 * Mounts track the agents that DECLARE a credential, which is a subset: an
 * agent may have none (openclaw), and it then gets a static mount but no
 * subpath of the shared credentials volume.
 */
const EXPECTED_MOUNTED = AGENT_SYNC_SPECS.filter(
  (a) => a.staticPaths[0]?.boxDir && a.credential && !credentialInConfigDir(a),
).map((a) => a.id);

/**
 * A credential kept in the agent's own config dir (antigravity's token sits in
 * `~/.gemini`) gets no credentials-volume mount: it would hide that dir.
 */
function credentialInConfigDir(a: (typeof AGENT_SYNC_SPECS)[number]): boolean {
  return a.credential?.cloudMountPath === a.staticPaths[0]?.boxDir;
}

/**
 * `sandbox-cloud` cannot import an agent package — that is the cycle — so the
 * staging closures arrive by registration, exactly as they do in production
 * (`@agentbox/agent-modules`). Registering the real stagers here keeps this test
 * exercising the real seeding path rather than a stub of it.
 */
/** Stage one host file as a single-entry tarball, or nothing when absent. */
async function stageHostFile(hostPath: string, entryName: string) {
  if (!(await pathExists(hostPath))) return emptyResult();
  return stageSingleFileTarball('creds', hostPath, entryName);
}

registerAgentCloudModule({
  id: 'claude',
  afterSeed: () => Promise.resolve(),
  stageCredentials: () =>
    stageHostFile(join(homedir(), '.agentbox', 'claude-credentials.json'), '.credentials.json'),
});
registerAgentCloudModule({
  id: 'codex',
  afterSeed: () => Promise.resolve(),
  stageCredentials: () => stageHostFile(join(homedir(), '.codex', 'auth.json'), 'auth.json'),
});
registerAgentCloudModule({
  id: 'opencode',
  afterSeed: () => Promise.resolve(),
  stageCredentials: () =>
    stageHostFile(join(homedir(), '.local', 'share', 'opencode', 'auth.json'), 'auth.json'),
});

describe('ensureAgentVolumesForCloud', () => {
  it('returns one subpath mount per registry agent, on the shared volume', async () => {
    const { backend } = makeMockBackend({});
    const res = await ensureAgentVolumesForCloud(backend);
    // Derived, not listed: the rows come from the registry now, so an agent
    // added later gets a mount instead of being silently absent.
    expect(res.agents).toEqual(EXPECTED_AGENTS);
    expect(res.mounts).toHaveLength(EXPECTED_MOUNTED.length);

    // Every mount shares the same volumeId (single shared volume).
    const volumeIds = new Set(res.mounts.map((m) => m.volumeId));
    expect(volumeIds.size).toBe(1);
    expect([...volumeIds][0]).toBe('mock-agentbox-credentials');

    // Each mount targets the per-agent cred dir with the expected subpath.
    const byPath = new Map(res.mounts.map((m) => [m.mountPath, m] as const));
    expect(byPath.get('/home/vscode/.agentbox-creds/claude')?.subpath).toBe('claude/');
    expect(byPath.get('/home/vscode/.agentbox-creds/codex')?.subpath).toBe('codex/');
    expect(byPath.get('/home/vscode/.agentbox-creds/opencode')?.subpath).toBe('opencode/');

    expect(res.env['OPENCODE_CONFIG_DIR']).toBe('/home/vscode/.local/share/opencode/config');
  });

  it('gives an agent with no cloud module its mounts anyway', async () => {
    // The bug this replaced: the table named three agents, so a fourth got no
    // credentials mount and no static mount — it simply was not in the box.
    // `example` has no cloud module at all, which is the hardest case: it must
    // still be mounted so an in-box login has somewhere to land.
    const { backend } = makeMockBackend({});
    const res = await ensureAgentVolumesForCloud(backend);
    expect(res.agents).toContain('example');
    const byPath = new Map(res.mounts.map((m) => [m.mountPath, m] as const));
    const cred = requireAgentCredential(AGENT_SYNC_SPECS.find((a) => a.id === 'example')!);
    // Both paths come from its registry row, with nothing hand-written here.
    expect(byPath.get(cred.cloudMountPath)?.subpath).toBe(cred.cloudSubpath);
  });

  it('derives every mount from the registry row, not a local copy', async () => {
    const { backend } = makeMockBackend({});
    const res = await ensureAgentVolumesForCloud(backend);
    const byPath = new Map(res.mounts.map((m) => [m.mountPath, m] as const));
    for (const spec of AGENT_SYNC_SPECS) {
      if (!spec.staticPaths[0]?.boxDir) continue;
      const cred = spec.credential;
      if (!cred) continue;
      if (credentialInConfigDir(spec)) {
        expect(byPath.get(cred.cloudMountPath), spec.id).toBeUndefined();
        continue;
      }
      expect(byPath.get(cred.cloudMountPath), spec.id).toBeDefined();
      expect(byPath.get(cred.cloudMountPath)?.subpath, spec.id).toBe(cred.cloudSubpath);
    }
  });

  it('reserves NO credentials-volume mount for an agent that declares none', async () => {
    // The shared `agentbox-credentials` volume is per-org, and a mount is a
    // reserved subpath in it. An agent with no host-side credential would never
    // have anything to put there, so it gets no mount at all — not a mount at an
    // invented path. openclaw is the live case.
    const { backend } = makeMockBackend({});
    const res = await ensureAgentVolumesForCloud(backend);
    const credentialless = AGENT_SYNC_SPECS.filter(
      (s) => !s.credential && s.staticPaths[0]?.boxDir,
    );
    expect(credentialless.map((s) => s.id)).toContain('openclaw');
    // It is still a real agent of this box: static config, run-env, install.
    for (const spec of credentialless) expect(res.agents).toContain(spec.id);
    // Every mount that IS reserved traces back to a declared credential.
    const declared = new Set(
      AGENT_SYNC_SPECS.flatMap((s) =>
        s.credential && !credentialInConfigDir(s) ? [s.credential.cloudMountPath] : [],
      ),
    );
    for (const mount of res.mounts) {
      expect(declared.has(mount.mountPath), `unexpected mount ${mount.mountPath}`).toBe(true);
      expect(mount.mountPath).toBeDefined();
      expect(mount.subpath).toBeDefined();
    }
    expect(res.mounts).toHaveLength(declared.size);
  });

  it('returns empty mounts but full agents list when backend has no volume primitive', async () => {
    const { backend } = makeMockBackend({});
    delete (backend as { ensureVolume?: unknown }).ensureVolume;
    const logs: string[] = [];
    const res = await ensureAgentVolumesForCloud(backend, { onLog: (l) => logs.push(l) });
    // Non-volume backends (e2b, vercel, hetzner) still get the seed: the
    // unified seedAgentVolumesIfFresh falls back to a direct extract into the
    // box-baked ~/.agentbox-creds/<agent>/ dirs. No volume to mount, but the
    // agent list must be populated so the seed actually runs.
    expect(res.mounts).toEqual([]);
    expect(res.agents).toEqual(EXPECTED_AGENTS);
    expect(res.env['OPENCODE_CONFIG_DIR']).toBe('/home/vscode/.local/share/opencode/config');
    expect(logs.some((l) => l.includes('has no volume primitive'))).toBe(true);
  });
});

describe('seedAgentVolumesIfFresh (credentials-only)', () => {
  // Fake HOME with no agent dirs → stage* helpers return null tarballPath.
  let fakeHome: string;
  const originalHome = process.env['HOME'];

  beforeAll(async () => {
    fakeHome = await mkdtemp(join(tmpdir(), 'agentbox-creds-test-'));
    process.env['HOME'] = fakeHome;
  });

  afterAll(async () => {
    if (originalHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = originalHome;
    await rm(fakeHome, { recursive: true, force: true });
  });

  it('skips agents whose credentials marker already exists', async () => {
    const { backend, uploadCalls, execCalls } = makeMockBackend({
      existingMarkers: new Set([
        '/home/vscode/.agentbox-creds/claude/.agentbox-seeded-at',
        '/home/vscode/.agentbox-creds/codex/.agentbox-seeded-at',
        '/home/vscode/.agentbox-creds/opencode/.agentbox-seeded-at',
      ]),
    });
    const logs: string[] = [];
    await seedAgentVolumesIfFresh(
      backend,
      { sandboxId: 's' },
      {
        onLog: (l) => logs.push(l),
      },
    );
    expect(uploadCalls).toEqual([]);
    // Only agents that actually have a credential stager are probed — one with
    // none is mounted and skipped without a round-trip to the box.
    expect(execCalls.filter((c) => c.cmd.startsWith('test -f ')).length).toBe(3);
    expect(execCalls.some((c) => c.cmd.includes('tar -xzf'))).toBe(false);
    expect(logs.every((l) => l.includes('already seeded') || l.includes('mounting only'))).toBe(
      true,
    );
  });

  // Tests below pass `agents: ['codex', 'opencode']` to exclude claude — the
  // claude credentials stage reads from `~/.agentbox/claude-credentials.json`
  // via STATE_DIR which is captured at module-load time, before the
  // beforeAll() hook can redirect HOME. Excluding claude keeps the dispatch
  // tests hermetic.

  it('does not upload when host has no credentials to stage (codex/opencode)', async () => {
    const { backend, uploadCalls } = makeMockBackend({});
    await seedAgentVolumesIfFresh(
      backend,
      { sandboxId: 's' },
      {
        agents: ['codex', 'opencode'],
      },
    );
    expect(uploadCalls).toEqual([]);
  });

  it('uploads codex auth.json + extracts into the codex cred dir when marker absent', async () => {
    const codexDir = join(fakeHome, '.codex');
    await mkdir(codexDir, { recursive: true });
    await writeFile(join(codexDir, 'auth.json'), '{"token":"redacted"}\n');
    // config.toml is static content — should NOT trigger a credentials seed.
    await writeFile(join(codexDir, 'config.toml'), 'model = "gpt-5"\n');

    const { backend, uploadCalls, execCalls } = makeMockBackend({});
    await seedAgentVolumesIfFresh(
      backend,
      { sandboxId: 's' },
      {
        agents: ['codex', 'opencode'],
      },
    );

    expect(uploadCalls).toHaveLength(1);
    expect(uploadCalls[0]!.remotePath).toBe('/tmp/agentbox-codex-creds.tar.gz');
    expect(
      execCalls.some(
        (c) => c.cmd.includes('tar -xzf') && c.cmd.includes('/home/vscode/.agentbox-creds/codex'),
      ),
    ).toBe(true);
    expect(uploadCalls.some((c) => c.remotePath.includes('opencode'))).toBe(false);

    await rm(codexDir, { recursive: true, force: true });
  });

  it('extracts as the box user via exec `user` (no in-shell sudo) on a non-volume backend', async () => {
    // remote-docker regression: the box docker image doesn't grant vscode
    // passwordless sudo, so the ephemeral extract must run AS vscode via
    // backend.exec's `user` option — NOT an in-shell `sudo -u vscode`, which
    // fails with "user vscode is not allowed to execute … as vscode" and leaves
    // the box credential-less.
    const codexDir = join(fakeHome, '.codex');
    await mkdir(codexDir, { recursive: true });
    await writeFile(join(codexDir, 'auth.json'), '{"token":"redacted"}\n');

    const { backend, execCalls } = makeMockBackend({});
    // No volume primitive → the ephemeral upload+extract path.
    delete (backend as { ensureVolume?: unknown }).ensureVolume;
    await seedAgentVolumesIfFresh(backend, { sandboxId: 's' }, { agents: ['codex'] });

    const extractCall = execCalls.find(
      (c) => c.cmd.includes('tar -xzf') && c.cmd.includes('/home/vscode/.agentbox-creds/codex'),
    );
    expect(extractCall).toBeDefined();
    expect(extractCall!.user).toBe('vscode');
    expect(extractCall!.cmd).not.toContain('sudo');

    await rm(codexDir, { recursive: true, force: true });
  });

  it('takes the ephemeral path on a linux-vm box even though the backend has a volume API', async () => {
    // Daytona's linux-vm accepts a volume mount, echoes it back in the DTO, and
    // never surfaces it in the guest. Answering "does the backend have volumes?"
    // instead of "does THIS box have one?" sent VM boxes down the volume branch,
    // which extracts as root with no --no-same-owner and then `cp -r` — landing
    // root:root 0600 credentials the vscode agent cannot read, which is exactly
    // how the box ended up at an interactive login prompt.
    const codexDir = join(fakeHome, '.codex');
    await mkdir(codexDir, { recursive: true });
    await writeFile(join(codexDir, 'auth.json'), '{"token":"redacted"}\n');

    const { backend, execCalls } = makeMockBackend({});
    // Volume primitive present — only the sandbox class says otherwise.
    expect(typeof backend.ensureVolume).toBe('function');
    await seedAgentVolumesIfFresh(
      backend,
      { sandboxId: 's', sandboxClass: 'linux-vm' },
      { agents: ['codex'] },
    );

    const extractCall = execCalls.find(
      (c) => c.cmd.includes('tar -xzf') && c.cmd.includes('/home/vscode/.agentbox-creds/codex'),
    );
    expect(extractCall).toBeDefined();
    expect(extractCall!.user).toBe('vscode');
    expect(extractCall!.cmd).toContain('--no-same-owner');
    // The volume branch's giveaway: a staging dir + cp instead of a direct extract.
    expect(execCalls.some((c) => c.cmd.includes('agentbox-creds-stage-'))).toBe(false);

    await rm(codexDir, { recursive: true, force: true });
  });

  it('keeps the volume path for a container-class box', async () => {
    const codexDir = join(fakeHome, '.codex');
    await mkdir(codexDir, { recursive: true });
    await writeFile(join(codexDir, 'auth.json'), '{"token":"redacted"}\n');

    const { backend, execCalls } = makeMockBackend({});
    await seedAgentVolumesIfFresh(
      backend,
      { sandboxId: 's', sandboxClass: 'container' },
      { agents: ['codex'] },
    );

    expect(execCalls.some((c) => c.cmd.includes('agentbox-creds-stage-'))).toBe(true);

    await rm(codexDir, { recursive: true, force: true });
  });
});

describe('extractCloudAgentCredentials', () => {
  let dir: string;
  const realClaude = JSON.stringify({ claudeAiOauth: { refreshToken: 'rt-real' } });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agentbox-extract-test-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // Mock backend whose `exec` answers `cat <path>` from a provided file map.
  function backendCatting(files: Record<string, string | undefined>): CloudBackend {
    return {
      name: 'mock',
      async provision(): Promise<CloudHandle> {
        return { sandboxId: 's' };
      },
      async get(): Promise<CloudHandle | null> {
        return { sandboxId: 's' };
      },
      async start() {},
      async stop() {},
      async pause() {},
      async resume() {},
      async destroy() {},
      async state(): Promise<CloudState> {
        return 'running';
      },
      async exec(_h, cmd: string): Promise<CloudExecResult> {
        const m = /^cat (\S+) 2>\/dev\/null$/.exec(cmd);
        if (m) {
          const content = files[m[1]!];
          return content === undefined
            ? { exitCode: 1, stdout: '', stderr: '' }
            : { exitCode: 0, stdout: content, stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      async uploadFile() {},
      async downloadFile() {},
      async listFiles(): Promise<CloudFileEntry[]> {
        return [];
      },
      async previewUrl(): Promise<CloudPreviewUrl> {
        return { url: 'https://mock/' };
      },
    };
  }

  it('writes only agents with a real credential (0600) and returns them', async () => {
    const backups = {
      claude: join(dir, 'claude-credentials.json'),
      codex: join(dir, 'codex-credentials.json'),
      opencode: join(dir, 'opencode-credentials.json'),
    };
    const backend = backendCatting({
      '/home/vscode/.claude/.credentials.json': realClaude,
      '/home/vscode/.codex/auth.json': '{}', // empty object → not "real" → skipped
      // opencode file missing → exec exit 1 → skipped
    });
    const extracted = await extractCloudAgentCredentials(backend, { sandboxId: 's' }, { backups });
    expect(extracted).toEqual(['claude']);
    expect(await readFile(backups.claude, 'utf8')).toBe(realClaude);
    expect((await stat(backups.claude)).mode & 0o777).toBe(0o600);
    await expect(stat(backups.codex)).rejects.toThrow();
    await expect(stat(backups.opencode)).rejects.toThrow();
  });

  it('extracts codex + opencode when their auth files are non-empty JSON', async () => {
    const backups = {
      claude: join(dir, 'c2.json'),
      codex: join(dir, 'codex2.json'),
      opencode: join(dir, 'oc2.json'),
    };
    const backend = backendCatting({
      '/home/vscode/.codex/auth.json': '{"OPENAI_API_KEY":"sk-x"}',
      '/home/vscode/.local/share/opencode/auth.json': '{"anthropic":{"type":"oauth"}}',
    });
    const extracted = await extractCloudAgentCredentials(backend, { sandboxId: 's' }, { backups });
    expect(extracted.sort()).toEqual(['codex', 'opencode']);
  });

  it('swallows a failing exec and returns []', async () => {
    const backend: CloudBackend = {
      ...backendCatting({}),
      async exec(): Promise<CloudExecResult> {
        throw new Error('transient');
      },
    };
    const logs: string[] = [];
    const extracted = await extractCloudAgentCredentials(
      backend,
      { sandboxId: 's' },
      { backups: { claude: join(dir, 'never.json') }, onLog: (l) => logs.push(l) },
    );
    expect(extracted).toEqual([]);
    expect(logs.some((l) => l.includes('extract failed'))).toBe(true);
  });
});

describe('cloudAccountAuthority (hub settings 3c)', () => {
  it('adds nothing for a default account that was never switched', async () => {
    const { cloudAccountAuthority } = await import('../src/sync/agent-credentials.js');
    expect(await cloudAccountAuthority(['claude'], {})).toEqual({ set: {}, unset: [] });
  });

  it("a box switched back to default takes the host's keys and drops the rest", async () => {
    const { cloudAccountAuthority } = await import('../src/sync/agent-credentials.js');
    const r = await cloudAccountAuthority(
      ['claude'],
      {},
      { switched: ['claude'], forwarded: { ANTHROPIC_API_KEY: 'host-key' } },
    );
    expect(r).toEqual({
      set: { ANTHROPIC_API_KEY: 'host-key' },
      unset: ['CLAUDE_CODE_OAUTH_TOKEN'],
    });
  });
});
