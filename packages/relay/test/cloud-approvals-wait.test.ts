import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CloudBackend } from '@agentbox/core';
import {
  CLOUD_APPROVAL_WAIT_MS,
  cloudWriteConfirm,
  executeCloudAction,
  setCloudBackendLoader,
} from '../src/host-actions.js';
import { DEFAULT_HOST_ACTION_MAX_AGE_MS } from '../src/host-action-queue.js';
import { PendingPrompts, PromptSubscribers } from '../src/prompts.js';
import type { HostAction } from '../src/types.js';

/**
 * A cloud (or remote-docker) box's gated host actions wait for an answer in
 * the hub's approvals, like docker's, instead of being refused because no
 * terminal is attached. The `*_NO_SUB` knobs still decide when set.
 */
const BRANCH = 'agentbox/box-one';
const ENV = ['AGENTBOX_PROMPT', 'AGENTBOX_GH_NO_SUB', 'AGENTBOX_GIT_PUSH_NO_SUB'] as const;

const backend = {
  name: 'fake',
  async exec(_handle: unknown, cmd: string) {
    if (cmd.includes('rev-parse --abbrev-ref HEAD')) {
      return { exitCode: 0, stdout: `${BRANCH}\n`, stderr: '' };
    }
    // Past the gate: fails with a message no gate produces.
    return { exitCode: 1, stdout: '', stderr: 'fake backend: past the gate' };
  },
} as unknown as CloudBackend;

let prompts: PendingPrompts;
let subscribers: PromptSubscribers;

function deps(): Parameters<typeof executeCloudAction>[1] {
  return { backendName: 'fake', boxId: 'box1', boxName: 'box-one', prompts, subscribers };
}

function forcePush(id = 'a1'): Promise<{ exitCode: number; stderr: string }> {
  const action: HostAction = {
    id,
    boxId: 'box1',
    method: 'git.push',
    params: { path: '/workspace', args: ['--force', 'main'] },
    createdAt: new Date().toISOString(),
  };
  return executeCloudAction(action, deps()) as Promise<{ exitCode: number; stderr: string }>;
}

beforeEach(async () => {
  for (const k of ENV) delete process.env[k];
  prompts = new PendingPrompts();
  subscribers = new PromptSubscribers();
  const dir = join(homedir(), '.agentbox');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'state.json'),
    JSON.stringify({
      version: 1,
      boxes: [
        {
          id: 'box1',
          name: 'box-one',
          provider: 'daytona',
          workspacePath: '/tmp',
          cloud: { sandboxId: 'sb1', workspaceBranch: BRANCH, sanctionedBranch: BRANCH },
        },
      ],
    }),
  );
  setCloudBackendLoader({
    id: 'test',
    resolveBackend: async () => backend,
    loadCloudCp: () => Promise.reject(new Error('not used')),
  });
});

afterEach(() => {
  for (const k of ENV) delete process.env[k];
  setCloudBackendLoader(undefined);
  vi.useRealTimers();
});

describe('cloud approvals with no terminal attached', () => {
  it('waits shorter than the box itself does', () => {
    expect(CLOUD_APPROVAL_WAIT_MS).toBeGreaterThan(0);
    // Room for the approved action to run (gh and host tools cap at 2 minutes).
    expect(DEFAULT_HOST_ACTION_MAX_AGE_MS - CLOUD_APPROVAL_WAIT_MS).toBeGreaterThanOrEqual(
      3 * 60 * 1000,
    );
  });

  it('a destructive push parks in the approvals list, and an approval runs it', async () => {
    const pending = forcePush();
    await expect.poll(() => prompts.all().length).toBe(1);
    const [a] = prompts.all();
    expect(a!.boxId).toBe('box1');
    expect(a!.ev.message).toMatch(/git push/);
    prompts.resolve(a!.id, 'y');
    const r = await pending;
    expect(r.stderr).toMatch(/past the gate/);
  });

  it('a refusal refuses', async () => {
    const pending = forcePush();
    await expect.poll(() => prompts.all().length).toBe(1);
    prompts.resolve(prompts.all()[0]!.id, 'n');
    expect(await pending).toMatchObject({ exitCode: 10, stderr: 'denied by user\n' });
  });

  it('an unanswered request is refused after the wait, with a clear message', async () => {
    vi.useFakeTimers();
    const pending = forcePush();
    await vi.waitFor(() => expect(prompts.all()).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(CLOUD_APPROVAL_WAIT_MS + 1);
    const r = await pending;
    expect(r.exitCode).toBe(10);
    expect(r.stderr).toMatch(/^git push: nobody answered the approval within 10 minutes/);
    expect(r.stderr).not.toMatch(/AGENTBOX_GH_NO_SUB/);
    expect(prompts.all()).toHaveLength(0);
  });

  it('a retry of the same request joins the pending one: one prompt, one run', async () => {
    const first = forcePush('a1');
    await expect.poll(() => prompts.all().length).toBe(1);
    const second = forcePush('a2');
    // Give the retry every chance to raise its own prompt.
    await new Promise((r) => setTimeout(r, 20));
    expect(prompts.all()).toHaveLength(1);
    prompts.resolve(prompts.all()[0]!.id, 'n');
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).toEqual(r2);
    expect(r1.stderr).toBe('denied by user\n');
    // Settled: a later identical request asks again.
    const third = forcePush('a3');
    await expect.poll(() => prompts.all().length).toBe(1);
    prompts.resolve(prompts.all()[0]!.id, 'n');
    await third;
  });

  it('AGENTBOX_GIT_PUSH_NO_SUB=deny still refuses at once, naming itself', async () => {
    process.env.AGENTBOX_GIT_PUSH_NO_SUB = 'deny';
    const r = await forcePush();
    expect(r.exitCode).toBe(10);
    expect(r.stderr).toMatch(/AGENTBOX_GIT_PUSH_NO_SUB=deny/);
    expect(prompts.all()).toHaveLength(0);
  });

  it('AGENTBOX_GIT_PUSH_NO_SUB=allow still skips the prompt', async () => {
    process.env.AGENTBOX_GIT_PUSH_NO_SUB = 'allow';
    const r = await forcePush();
    expect(r.stderr).toMatch(/past the gate/);
    expect(prompts.all()).toHaveLength(0);
  });

  it('an attached terminal still gets the prompt, and the knobs do not apply to it', async () => {
    process.env.AGENTBOX_GIT_PUSH_NO_SUB = 'deny';
    const seen: string[] = [];
    subscribers.addListener('box1', (event) => seen.push(event));
    const pending = forcePush();
    await expect.poll(() => prompts.all().length).toBe(1);
    expect(seen).toContain('prompt-ask');
    prompts.resolve(prompts.all()[0]!.id, 'y');
    expect((await pending).stderr).toMatch(/past the gate/);
  });
});

describe('cloudWriteConfirm (gh, host tools)', () => {
  const confirm = () =>
    cloudWriteConfirm(deps() as Parameters<typeof cloudWriteConfirm>[0], 'tool request aws', '/w', [
      'aws',
    ]);

  it('parks the request; approve proceeds, refuse refuses', async () => {
    const ok = confirm();
    await expect.poll(() => prompts.all().length).toBe(1);
    expect(prompts.all()[0]!.ev.message).toMatch(/tool request aws/);
    prompts.resolve(prompts.all()[0]!.id, 'y');
    expect(await ok).toBeNull();

    const no = confirm();
    await expect.poll(() => prompts.all().length).toBe(1);
    prompts.resolve(prompts.all()[0]!.id, 'n');
    expect(await no).toMatchObject({ exitCode: 10, stderr: 'denied by user\n' });
  });

  it('times out naming the request, not a gh variable', async () => {
    vi.useFakeTimers();
    const pending = confirm();
    await vi.waitFor(() => expect(prompts.all()).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(CLOUD_APPROVAL_WAIT_MS + 1);
    const r = await pending;
    expect(r?.stderr).toMatch(/^tool request aws: nobody answered/);
    expect(r?.stderr).not.toMatch(/NO_SUB/);
  });

  it('AGENTBOX_GH_NO_SUB=deny|allow keep their meaning when set', async () => {
    process.env.AGENTBOX_GH_NO_SUB = 'deny';
    expect((await confirm())?.stderr).toMatch(/AGENTBOX_GH_NO_SUB=deny/);
    process.env.AGENTBOX_GH_NO_SUB = 'allow';
    expect(await confirm()).toBeNull();
    expect(prompts.all()).toHaveLength(0);
  });

  it('AGENTBOX_PROMPT=off still approves without asking', async () => {
    process.env.AGENTBOX_PROMPT = 'off';
    expect(await confirm()).toBeNull();
    expect(prompts.all()).toHaveLength(0);
  });
});
