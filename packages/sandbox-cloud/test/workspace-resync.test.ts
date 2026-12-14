import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOX_REAL_GIT,
  type CloudBackend,
  type CloudHandle,
  type ResyncWorktree,
} from '@agentbox/core';

// Host git runs via execa; route by argv so the pre-fetch is deterministic.
const { execaMock } = vi.hoisted(() => ({ execaMock: vi.fn() }));
vi.mock('execa', () => ({ execa: execaMock }));

import { resyncCloudWorkspace } from '../src/sync/workspace-resync.js';

const HOST_TIP = 'a'.repeat(40);
const BASE = 'b'.repeat(40); // shared ancestor (fork base)
const BOX_TIP = 'c'.repeat(40); // box-only commit

// Fake host git: the box branch's newest commit (BOX_TIP) is absent on the host;
// BASE is present → BASE is the shared ancestor P.
function routeExeca(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  const j = args.join(' ');
  if (j.includes('rev-parse HEAD')) return { exitCode: 0, stdout: HOST_TIP, stderr: '' };
  if (j.includes('cat-file --batch-check')) {
    // batch-check echoes: present commits get "<sha> commit <n>", absent "<sha> missing".
    return { exitCode: 0, stdout: `${BOX_TIP} missing\n${BASE} commit 42`, stderr: '' };
  }
  // HOST_TIP is not in the box's history (the host moved on).
  if (j.includes('merge-base --is-ancestor')) return { exitCode: 1, stdout: '', stderr: '' };
  if (j.includes('stash create')) return { exitCode: 0, stdout: '', stderr: '' }; // clean host
  if (j.includes('bundle create')) return { exitCode: 0, stdout: '', stderr: '' };
  if (j.includes('update-ref')) return { exitCode: 0, stdout: '', stderr: '' };
  if (j.includes('ls-files')) return { exitCode: 0, stdout: '', stderr: '' }; // no untracked
  return { exitCode: 0, stdout: '', stderr: '' };
}

const boxExec: string[] = [];
function makeBackend(name: string): CloudBackend {
  return {
    name,
    async exec(_h: CloudHandle, cmd: string) {
      boxExec.push(cmd);
      // The box branch = fork base (BASE) + a box-only commit (BOX_TIP), newest first.
      if (cmd.includes('rev-list --max-count')) {
        return { exitCode: 0, stdout: `${BOX_TIP}\n${BASE}`, stderr: '' };
      }
      // status --porcelain → clean; MERGE_HEAD verify → fail (treat as fast-forward);
      // everything else → ok empty. Enough for the concern to issue its commands.
      return { exitCode: cmd.includes('MERGE_HEAD') ? 1 : 0, stdout: '', stderr: '' };
    },
    async uploadFile() {},
  } as unknown as CloudBackend;
}

const handle: CloudHandle = { sandboxId: 'sb-1' };
const worktree: ResyncWorktree = {
  containerPath: '/workspace',
  hostMainRepo: '/host/repo',
  branch: 'agentbox/demo',
};

beforeEach(() => {
  execaMock.mockReset();
  execaMock.mockImplementation((_bin: string, args: string[]) => Promise.resolve(routeExeca(args)));
  boxExec.length = 0;
});

describe('resyncCloudWorkspace pre-fetch', () => {
  it('bundles P..H excluding ^base and fetches it into the box — never reset --hard', async () => {
    const backend = makeBackend('hetzner');
    await resyncCloudWorkspace(backend, handle, [worktree]);

    const execaCalls = execaMock.mock.calls.map((c) => (c[1] as string[]).join(' '));
    // Bundle excludes what the box already holds (`^BASE`) and ships the target.
    const bundle = execaCalls.find((c) => c.includes('bundle create'));
    expect(bundle).toBeDefined();
    expect(bundle).toContain('refs/agentbox-resync/target');
    expect(bundle).toContain(`^${BASE}`);

    // The box fetches the private refs from the uploaded bundle, with the real
    // git: the box's git shim (first on PATH) refuses a positional bundle path.
    const fetch = boxExec.find(
      (c) => c.includes('fetch --no-tags') && c.includes('refs/agentbox-resync/target'),
    );
    expect(fetch).toContain(`${BOX_REAL_GIT} -C `);

    // DATA-LOSS GUARD: the live-box resync must NEVER reset --hard / checkout -f
    // (that would drop in-box commits). Merge-only.
    expect(boxExec.some((c) => /reset\s+--hard/.test(c))).toBe(false);
    expect(boxExec.some((c) => /checkout\s+-f/.test(c))).toBe(false);
  });

  it('ships only the host stash when the host tip is already in the box (box branch pushed back)', async () => {
    const STASH = 'd'.repeat(40);
    execaMock.mockImplementation((_bin: string, args: string[]) => {
      const j = args.join(' ');
      if (j.includes('merge-base --is-ancestor'))
        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      if (j.includes('stash create'))
        return Promise.resolve({ exitCode: 0, stdout: STASH, stderr: '' });
      return Promise.resolve(routeExeca(args));
    });
    await resyncCloudWorkspace(makeBackend('hetzner'), handle, [worktree]);
    const bundle = execaMock.mock.calls
      .map((c) => (c[1] as string[]).join(' '))
      .find((c) => c.includes('bundle create'));
    expect(bundle).toContain('refs/agentbox-resync/stash');
    expect(bundle).not.toContain('refs/agentbox-resync/target');
    expect(boxExec.some((c) => c.includes(`stash apply ${STASH}`))).toBe(true);
  });

  it('overlays untracked only (no bundle, no merge) when no shared ancestor exists', async () => {
    // Host has neither the box tip nor the base → P not found.
    execaMock.mockImplementation((_bin: string, args: string[]) => {
      const j = args.join(' ');
      if (j.includes('cat-file --batch-check')) {
        return Promise.resolve({ exitCode: 0, stdout: `${BOX_TIP} missing`, stderr: '' });
      }
      return Promise.resolve(routeExeca(args));
    });
    const backend = makeBackend('hetzner');
    await resyncCloudWorkspace(backend, handle, [worktree]);

    const execaCalls = execaMock.mock.calls.map((c) => (c[1] as string[]).join(' '));
    expect(execaCalls.some((c) => c.includes('bundle create'))).toBe(false);
    // No merge issued against the target ref.
    expect(
      boxExec.some((c) => c.includes('merge') && c.includes('refs/agentbox-resync/target')),
    ).toBe(false);
  });

  it('runs the untracked probe as root on vercel (avoids the $()/while re-parse hang)', async () => {
    const seenUsers: Array<string | undefined> = [];
    const backend = {
      name: 'vercel',
      async exec(_h: CloudHandle, cmd: string, opts?: { user?: string }) {
        boxExec.push(cmd);
        if (cmd.includes('base64 -d')) seenUsers.push(opts?.user);
        if (cmd.includes('rev-list --max-count'))
          return { exitCode: 0, stdout: `${BOX_TIP}\n${BASE}`, stderr: '' };
        // Report one untracked host file so the probe actually runs.
        return { exitCode: cmd.includes('MERGE_HEAD') ? 1 : 0, stdout: '', stderr: '' };
      },
      async uploadFile() {},
    } as unknown as CloudBackend;
    // Host has one untracked file so the concern probes the box.
    execaMock.mockImplementation((_bin: string, args: string[]) => {
      const j = args.join(' ');
      if (j.includes('ls-files'))
        return Promise.resolve({ exitCode: 0, stdout: 'note.txt\0', stderr: '' });
      return Promise.resolve(routeExeca(args));
    });
    await resyncCloudWorkspace(backend, handle, [worktree]);
    // The probe ran and every probe invocation was as root.
    expect(seenUsers.length).toBeGreaterThan(0);
    expect(seenUsers.every((u) => u === 'root')).toBe(true);
  });

  it('ABORTS when the untracked probe fails — never treats it as an empty box', async () => {
    // Fail-closed. A partial/empty token map reads as "the box has none of these
    // paths", and the overlay then copies every host file over the box's — the
    // inverse of the box-wins contract this whole path exists to keep.
    const backend = {
      name: 'hetzner',
      async exec(_h: CloudHandle, cmd: string) {
        boxExec.push(cmd);
        if (cmd.includes('rev-list --max-count')) {
          return { exitCode: 0, stdout: `${BOX_TIP}\n${BASE}`, stderr: '' };
        }
        if (cmd.includes('base64 -d')) return { exitCode: 7, stdout: '', stderr: 'probe exploded' };
        return { exitCode: cmd.includes('MERGE_HEAD') ? 1 : 0, stdout: '', stderr: '' };
      },
      async uploadFile() {},
    } as unknown as CloudBackend;
    execaMock.mockImplementation((_bin: string, args: string[]) => {
      const j = args.join(' ');
      if (j.includes('ls-files')) {
        return Promise.resolve({ exitCode: 0, stdout: 'note.txt\0', stderr: '' });
      }
      return Promise.resolve(routeExeca(args));
    });
    await expect(resyncCloudWorkspace(backend, handle, [worktree])).rejects.toThrow(
      /probe exploded/,
    );
    // And nothing was pushed into the box on the strength of a failed probe.
    expect(boxExec.some((c) => c.includes('tar') && c.includes('-xf'))).toBe(false);
  });

  it('chunks the untracked probe so no single exec exceeds MAX_ARG_STRLEN', async () => {
    // The path list rides in as ONE base64 argv entry; Linux caps that at 128 KiB.
    // Unchunked, a repo with a few thousand untracked files simply fails.
    const MAX_ARG_STRLEN = 128 * 1024;
    const untracked = Array.from(
      { length: 9000 },
      (_, i) => `assets/chunk-${String(i).padStart(6, '0')}.js`,
    );
    const probes: string[] = [];
    const backend = {
      name: 'hetzner',
      async exec(_h: CloudHandle, cmd: string) {
        boxExec.push(cmd);
        if (cmd.includes('base64 -d')) probes.push(cmd);
        if (cmd.includes('rev-list --max-count')) {
          return { exitCode: 0, stdout: `${BOX_TIP}\n${BASE}`, stderr: '' };
        }
        return { exitCode: cmd.includes('MERGE_HEAD') ? 1 : 0, stdout: '', stderr: '' };
      },
      async uploadFile() {},
    } as unknown as CloudBackend;
    execaMock.mockImplementation((_bin: string, args: string[]) => {
      const j = args.join(' ');
      if (j.includes('ls-files')) {
        return Promise.resolve({ exitCode: 0, stdout: `${untracked.join('\0')}\0`, stderr: '' });
      }
      if (j.includes('hash-object'))
        return Promise.resolve({ exitCode: 0, stdout: 'ff', stderr: '' });
      return Promise.resolve(routeExeca(args));
    });
    await resyncCloudWorkspace(backend, handle, [worktree]);
    expect(probes.length).toBeGreaterThan(1);
    for (const p of probes) expect(p.length).toBeLessThan(MAX_ARG_STRLEN);
  });
});
