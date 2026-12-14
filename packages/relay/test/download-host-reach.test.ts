import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CloudBackend } from '@agentbox/core';
import { DEFAULT_ENV_PATTERNS } from '@agentbox/sandbox-core';
import { executeHostReachAction } from '../src/daemon.js';
import { executeCloudAction, setCloudBackendLoader } from '../src/host-actions.js';
import { hostReachRouteFor } from '../src/checkouts/route.js';
import { PendingPrompts, PromptSubscribers } from '../src/prompts.js';
import {
  brokersToHostReach,
  downloadUnreachableMessage,
  isHostReachMethod,
} from '../src/server.js';
import type { HostAction } from '../src/types.js';

/**
 * Box-initiated downloads on a control box: every `download.*` kind goes to the
 * PC that owns the box over host-reach (the control box has no project and no
 * ~/.claude to write into), and that PC can execute each kind for a cloud box.
 */

const KINDS = ['workspace', 'env', 'config', 'claude'] as const;

describe('which requests a relay brokers to a PC', () => {
  it.each(KINDS)('brokers download.%s from a control box for a cloud box', (kind) => {
    expect(isHostReachMethod(`download.${kind}`)).toBe(true);
    expect(
      brokersToHostReach({
        controlPlane: true,
        boxKind: 'cloud',
        method: `download.${kind}`,
        workspaceHere: false,
      }),
    ).toBe(true);
  });

  it.each(KINDS)('a local hub runs download.%s itself, as before', (kind) => {
    expect(
      brokersToHostReach({
        controlPlane: false,
        boxKind: 'cloud',
        method: `download.${kind}`,
        workspaceHere: false,
      }),
    ).toBe(false);
  });

  it('a control box with the workspace on its own disk (hub expose) runs it itself', () => {
    expect(
      brokersToHostReach({
        controlPlane: true,
        boxKind: 'cloud',
        method: 'download.env',
        workspaceHere: true,
      }),
    ).toBe(false);
  });

  it('cp and tool.* still broker; git and checkpoints do not', () => {
    const on = (method: string) =>
      brokersToHostReach({ controlPlane: true, boxKind: 'cloud', method, workspaceHere: false });
    expect(on('cp.toHost')).toBe(true);
    expect(on('cp.fromHost')).toBe(true);
    expect(on('tool.exec')).toBe(true);
    expect(on('git.push')).toBe(false);
    expect(on('checkpoint.create')).toBe(false);
    expect(on('download.other')).toBe(false);
  });
});

describe('a download with no PC to take it', () => {
  it.each(KINDS)('download.%s for a box with no recorded origin is refused', (kind) => {
    const r = hostReachRouteFor({ boxId: 'b' }, `download.${kind}`, { kind }, []);
    expect(r).toMatchObject({ kind: 'refused' });
    if (r.kind !== 'refused') return;
    expect(r.error).toMatch(/no recorded computer/);
    // The suggested command matches the kind, never the workspace download for env.
    if (kind === 'claude') expect(r.error).toContain('agentbox download claude <box>');
    if (kind === 'env' || kind === 'config') expect(r.error).toContain('agentbox cp');
  });

  it.each(KINDS)('download.%s goes to the origin PC only', (kind) => {
    const r = hostReachRouteFor(
      { boxId: 'b', originMachineId: 'pc-a', originMachineLabel: 'laptop' },
      `download.${kind}`,
      { kind },
      [],
    );
    expect(r).toMatchObject({
      kind: 'routed',
      route: { candidates: [{ deviceId: 'pc-a', role: 'origin', label: 'laptop' }] },
    });
  });

  it('says why per kind and names a command that works there', () => {
    const env = downloadUnreachableMessage('bx', 'never-connected', 'laptop', 'env');
    expect(env).toMatch(/the computer it was created from \(laptop\) is not connected/);
    expect(env).toContain('Start AgentBox there (`agentbox relay start`) and retry.\n');
    expect(env).not.toContain('--with-env');
    const claude = downloadUnreachableMessage('bx', 'went-away', undefined, 'claude');
    expect(claude).toContain('~/.claude');
    expect(claude).toContain('agentbox download claude bx');
    expect(downloadUnreachableMessage('bx', 'never-connected')).toContain(
      'run it there: agentbox download bx\n',
    );
  });
});

describe('the PC executes every download kind for a cloud box', () => {
  let dir: string;
  const calls: { fn: string; args: unknown[] }[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dl-reach-'));
    calls.length = 0;
    await mkdir(join(homedir(), '.agentbox'), { recursive: true });
    await writeFile(
      join(homedir(), '.agentbox', 'state.json'),
      JSON.stringify({
        version: 1,
        boxes: [
          {
            id: 'box-1',
            name: 'b1',
            provider: 'hetzner',
            workspacePath: dir,
            createdAt: new Date().toISOString(),
            cloud: { backend: 'hetzner', sandboxId: '42' },
          },
        ],
      }),
    );
    const backend = { name: 'hetzner' } as unknown as CloudBackend;
    setCloudBackendLoader({
      id: 'test',
      resolveBackend: () => Promise.resolve(backend),
      loadCloudCp: () =>
        Promise.resolve({
          pullCloudDirContents: (...args: unknown[]) => {
            calls.push({ fn: 'pullCloudDirContents', args });
            return Promise.resolve({ finalPath: dir });
          },
          pullCloudFilesByName: (...args: unknown[]) => {
            calls.push({ fn: 'pullCloudFilesByName', args });
            return Promise.resolve({ finalPath: dir, files: ['.env', 'api/.env.local'] });
          },
          pullAgentConfigFromCloudBox: (...args: unknown[]) => {
            calls.push({ fn: 'pullAgentConfigFromCloudBox', args });
            return Promise.resolve({ newItems: ['skills/foo'] });
          },
        }),
    });
  });

  afterEach(async () => {
    setCloudBackendLoader(undefined);
    await rm(dir, { recursive: true, force: true });
  });

  async function approved(kind: (typeof KINDS)[number]) {
    const prompts = new PendingPrompts();
    const action: HostAction = {
      id: 'a1',
      boxId: 'box-1',
      method: `download.${kind}`,
      params: { kind },
      createdAt: new Date().toISOString(),
    };
    const p = executeCloudAction(action, {
      backendName: 'hetzner',
      boxId: 'box-1',
      boxName: 'b1',
      hostFolder: dir,
      prompts,
      subscribers: new PromptSubscribers(),
      // Even under the safe-action rule, a download always asks.
      autoApproveSafeHostActions: true,
      log: () => {},
    });
    for (let i = 0; i < 100 && prompts.size() === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(prompts.size()).toBe(1);
    const detail = String((prompts.all()[0]!.ev as { detail?: string }).detail);
    prompts.resolve(prompts.all()[0]!.id, 'y');
    return { result: await p, detail };
  }

  it('env lands the env/config files in this PC checkout', async () => {
    const { result, detail } = await approved('env');
    expect(result.exitCode).toBe(0);
    expect(detail).toContain('OVERWRITES');
    expect(detail).toContain(dir);
    expect(calls.map((c) => c.fn)).toEqual(['pullCloudFilesByName']);
    expect(calls[0]!.args.slice(2)).toEqual(['/workspace', dir, DEFAULT_ENV_PATTERNS]);
    expect(result.stdout).toContain('downloaded 2 env/config file(s)');
  });

  it('config lands agentbox.yaml in this PC checkout', async () => {
    const { result } = await approved('config');
    expect(result.exitCode).toBe(0);
    expect(calls[0]!.fn).toBe('pullCloudFilesByName');
    expect(calls[0]!.args.slice(2)).toEqual(['/workspace', dir, ['agentbox.yaml']]);
  });

  it("claude pulls through the agent's registered pull into ~/.claude", async () => {
    const { result, detail } = await approved('claude');
    expect(result.exitCode).toBe(0);
    expect(detail).toContain('~/.claude');
    expect(calls.map((c) => c.fn)).toEqual(['pullAgentConfigFromCloudBox']);
    expect(calls[0]!.args[2]).toBe('claude');
    expect(result.stdout).toContain('downloaded 1 extension(s) into ~/.claude');
  });

  it('workspace still pulls the whole /workspace', async () => {
    const { result } = await approved('workspace');
    expect(result.exitCode).toBe(0);
    expect(calls.map((c) => c.fn)).toEqual(['pullCloudDirContents']);
  });

  it('a claude download is not refused because the checkout moved (it writes ~/.claude)', async () => {
    const prompts = new PendingPrompts();
    const p = executeHostReachAction(
      {
        id: 'a1',
        boxId: 'box-1',
        method: 'download.claude',
        params: { kind: 'claude' },
        createdAt: new Date().toISOString(),
        route: {
          repoKey: 'github.com/acme/app',
          folder: join(dir, 'renamed-away'),
          role: 'origin',
          box: { name: 'b1', backend: 'hetzner', originMachineId: 'pc-a' },
        },
      },
      {
        prompts,
        subscribers: new PromptSubscribers(),
        log: () => {},
        cache: { controlPlaneUrl: 'http://hub.invalid', adminToken: 't' },
        machineId: () => 'pc-a',
        // This PC's record does not match the routed repo either, so the routed
        // (moved) folder is the only one in play: the case the old code refused.
        repoKeyOf: () => Promise.resolve(undefined),
      },
    );
    for (let i = 0; i < 100 && prompts.size() === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(prompts.size()).toBe(1);
    prompts.resolve(prompts.all()[0]!.id, 'y');
    expect(await p).toMatchObject({ exitCode: 0 });
    expect(calls.map((c) => c.fn)).toEqual(['pullAgentConfigFromCloudBox']);
  });

  it('an env download for a moved checkout is still declined', async () => {
    const r = await executeHostReachAction(
      {
        id: 'a1',
        boxId: 'box-1',
        method: 'download.env',
        params: { kind: 'env' },
        createdAt: new Date().toISOString(),
        route: {
          repoKey: 'github.com/acme/app',
          folder: join(dir, 'renamed-away'),
          role: 'origin',
        },
      },
      {
        prompts: new PendingPrompts(),
        subscribers: new PromptSubscribers(),
        log: () => {},
        cache: { controlPlaneUrl: 'http://hub.invalid', adminToken: 't' },
      },
    );
    expect(r).toEqual({ decline: expect.stringMatching(/renamed-away is gone/) });
  });

  it('a denied download writes nothing', async () => {
    const prompts = new PendingPrompts();
    const p = executeCloudAction(
      {
        id: 'a1',
        boxId: 'box-1',
        method: 'download.env',
        params: { kind: 'env' },
        createdAt: new Date().toISOString(),
      },
      {
        backendName: 'hetzner',
        boxId: 'box-1',
        hostFolder: dir,
        prompts,
        subscribers: new PromptSubscribers(),
        log: () => {},
      },
    );
    for (let i = 0; i < 100 && prompts.size() === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    prompts.resolve(prompts.all()[0]!.id, 'n');
    expect((await p).exitCode).toBe(10);
    expect(calls).toEqual([]);
  });
});
