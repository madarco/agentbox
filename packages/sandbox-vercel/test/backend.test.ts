import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';

// Mock the SDK loader so the backend never touches the real @vercel/sandbox.
const mocks = vi.hoisted(() => {
  return {
    get: vi.fn(),
    create: vi.fn(),
    list: vi.fn(),
    snapshotGet: vi.fn(),
  };
});

vi.mock('../src/sdk.js', () => ({
  resolveCredentials: () => ({}),
  ensureFreshCredentials: () => Promise.resolve(),
  Sandbox: {
    get: mocks.get,
    create: mocks.create,
    list: mocks.list,
  },
  Snapshot: {
    get: mocks.snapshotGet,
  },
}));

import {
  vercelBackend,
  buildExposedPorts,
  VERCEL_MAX_PORTS,
  parseNetworkPolicy,
  parseVercelVcpus,
  deleteVercelSnapshot,
} from '../src/backend.js';

function fakeSandbox(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'box-1',
    status: 'running',
    currentSnapshotId: undefined,
    runCommand: vi.fn(),
    stop: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    snapshot: vi.fn(async () => ({ snapshotId: 'snap_new' })),
    ...over,
  };
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
});

describe('vercelBackend.state', () => {
  it('maps running → running', async () => {
    mocks.get.mockResolvedValue(fakeSandbox({ status: 'running' }));
    expect(await vercelBackend.state({ sandboxId: 'box-1' })).toBe('running');
  });

  it('maps stopped → paused (persistent auto-snapshot is resumable)', async () => {
    mocks.get.mockResolvedValue(fakeSandbox({ status: 'stopped' }));
    expect(await vercelBackend.state({ sandboxId: 'box-1' })).toBe('paused');
  });

  it('maps transitional snapshotting → running', async () => {
    mocks.get.mockResolvedValue(fakeSandbox({ status: 'snapshotting' }));
    expect(await vercelBackend.state({ sandboxId: 'box-1' })).toBe('running');
  });

  it('maps failed → missing', async () => {
    mocks.get.mockResolvedValue(fakeSandbox({ status: 'failed' }));
    expect(await vercelBackend.state({ sandboxId: 'box-1' })).toBe('missing');
  });

  it('returns missing when the sandbox is not found', async () => {
    mocks.get.mockRejectedValue(new Error('not_found'));
    expect(await vercelBackend.state({ sandboxId: 'gone' })).toBe('missing');
  });
});

describe('vercelBackend.exec', () => {
  type RunArg = { args: string[]; sudo: boolean };
  const firstRunArg = (fn: ReturnType<typeof vi.fn>): RunArg =>
    (fn.mock.calls[0] as unknown as [RunArg])[0];

  it('runs as vscode by default and returns split streams', async () => {
    const runCommand = vi.fn(() =>
      Promise.resolve({ exitCode: 0, stdout: async () => 'hello\n', stderr: async () => '' }),
    );
    mocks.get.mockResolvedValue(fakeSandbox({ runCommand }));

    const r = await vercelBackend.exec({ sandboxId: 'box-1' }, 'echo hello');
    expect(r).toEqual({ exitCode: 0, stdout: 'hello\n', stderr: '' });
    // The command should be wrapped to drop privileges to vscode.
    const arg = firstRunArg(runCommand);
    expect(arg.sudo).toBe(true);
    expect(arg.args.join(' ')).toMatch(/sudo -u vscode -H bash -lc/);
  });

  it('runs directly as root when user=root (no privilege drop)', async () => {
    const runCommand = vi.fn(() =>
      Promise.resolve({ exitCode: 0, stdout: async () => '', stderr: async () => '' }),
    );
    mocks.get.mockResolvedValue(fakeSandbox({ runCommand }));

    await vercelBackend.exec({ sandboxId: 'box-1' }, 'whoami', { user: 'root' });
    const arg = firstRunArg(runCommand);
    expect(arg.sudo).toBe(true);
    expect(arg.args.join(' ')).not.toMatch(/sudo -u vscode/);
  });

  it('exports a valid env var with a shell-quoted value', async () => {
    const runCommand = vi.fn(() =>
      Promise.resolve({ exitCode: 0, stdout: async () => '', stderr: async () => '' }),
    );
    mocks.get.mockResolvedValue(fakeSandbox({ runCommand }));

    await vercelBackend.exec({ sandboxId: 'box-1' }, 'env', {
      user: 'root',
      env: { FOO: "a'b; rm -rf /" },
    });
    const arg = firstRunArg(runCommand);
    // Key bare, value quoted — the injection lives in the value and is neutralised.
    expect(arg.args.join(' ')).toContain("export FOO='a'\\''b; rm -rf /'");
  });

  it('rejects an env var name with shell metacharacters (injection guard)', async () => {
    mocks.get.mockResolvedValue(fakeSandbox({ runCommand: vi.fn() }));
    await expect(
      vercelBackend.exec({ sandboxId: 'box-1' }, 'echo hi', { env: { 'x;rm -rf /': '1' } }),
    ).rejects.toThrow(/invalid env var name/);
  });
});

describe('vercelBackend.destroy', () => {
  it('deletes the sandbox and purges its current snapshot', async () => {
    const snapDelete = vi.fn(async () => undefined);
    const sb = fakeSandbox({ currentSnapshotId: 'snap_live' });
    mocks.get.mockResolvedValue(sb);
    mocks.snapshotGet.mockResolvedValue({ delete: snapDelete });

    await vercelBackend.destroy({ sandboxId: 'box-1' });
    expect(sb.delete as ReturnType<typeof vi.fn>).toHaveBeenCalled();
    expect(snapDelete).toHaveBeenCalled();
  });

  it('does NOT delete the source snapshot a box still sits on (protects the base)', async () => {
    const snapDelete = vi.fn(async () => undefined);
    // currentSnapshotId === sourceSnapshotId → the box never made its own
    // snapshot; deleting it would nuke the shared base/checkpoint.
    const sb = fakeSandbox({ currentSnapshotId: 'snap_base', sourceSnapshotId: 'snap_base' });
    mocks.get.mockResolvedValue(sb);
    mocks.snapshotGet.mockResolvedValue({ delete: snapDelete });

    await vercelBackend.destroy({ sandboxId: 'box-1' });
    expect(sb.delete as ReturnType<typeof vi.fn>).toHaveBeenCalled();
    expect(snapDelete).not.toHaveBeenCalled();
  });

  it('is idempotent when the sandbox is already gone', async () => {
    mocks.get.mockRejectedValue(new Error('not_found'));
    await expect(vercelBackend.destroy({ sandboxId: 'gone' })).resolves.toBeUndefined();
  });
});

describe('vercelBackend.provision', () => {
  it('pins snapshots to never-expire and never auto-deletes evicted ones', async () => {
    mocks.create.mockResolvedValue(fakeSandbox());
    // The post-create credential push resolves a sandbox; give it the methods
    // it touches so a push failure doesn't mask the assertions below.
    mocks.get.mockResolvedValue(
      fakeSandbox({
        writeFiles: vi.fn(async () => undefined),
        runCommand: vi.fn(async () => ({
          exitCode: 0,
          stdout: async () => '',
          stderr: async () => '',
        })),
      }),
    );

    await vercelBackend.provision({
      name: 'box-1',
      image: 'agentbox/box:dev',
      snapshot: 'snap_base',
      env: {},
    } as never);

    const arg = mocks.create.mock.calls[0]![0] as {
      source: unknown;
      snapshotExpiration: number;
      keepLastSnapshots: { count: number; expiration: number; deleteEvicted: boolean };
    };
    expect(arg.source).toEqual({ type: 'snapshot', snapshotId: 'snap_base' });
    expect(arg.snapshotExpiration).toBe(0);
    expect(arg.keepLastSnapshots).toMatchObject({ count: 1, expiration: 0, deleteEvicted: false });
  });
});

describe('vercelBackend swap wiring', () => {
  // A Vercel microVM has ~4 GB and no swap; `swapon` works there (measured).
  // No cloud-init, so swap is set up over a root exec after create and
  // re-activated on start, before the bootstrap kick starts the box's tasks.
  type RunArg = { cmd: string; args: string[]; sudo: boolean };
  function sandboxRecordingRuns(): { sb: Record<string, unknown>; runs: RunArg[] } {
    const runs: RunArg[] = [];
    const sb = fakeSandbox({
      runCommand: vi.fn(async (a: RunArg) => {
        runs.push(a);
        return {
          exitCode: 0,
          stdout: async () => 'agentbox-swap: 2048 MiB on /swapfile\n',
          stderr: async () => '',
        };
      }),
    });
    return { sb, runs };
  }

  it('sets up swap as root right after create, honouring box.swap', async () => {
    const { sb, runs } = sandboxRecordingRuns();
    mocks.create.mockResolvedValue(fakeSandbox());
    mocks.get.mockResolvedValue(sb);
    const logs: string[] = [];
    await vercelBackend.provision({
      name: 'box-1',
      image: 'agentbox/box:dev',
      snapshot: 'snap_base',
      swap: '3G',
      onLog: (l: string) => logs.push(l),
    } as never);
    expect(runs).toHaveLength(1);
    // Root: no privilege drop to vscode.
    expect(runs[0]!.sudo).toBe(true);
    expect(runs[0]!.args[1]).not.toContain('sudo -u vscode');
    expect(runs[0]!.args[1]).toContain("/usr/local/sbin/agentbox-swap '3072' || true");
    expect(logs).toContain('vercel: agentbox-swap: 2048 MiB on /swapfile');
  });

  it('box.swap=off still runs the script, which removes a carried swapfile', async () => {
    const { sb, runs } = sandboxRecordingRuns();
    mocks.create.mockResolvedValue(fakeSandbox());
    mocks.get.mockResolvedValue(sb);
    await vercelBackend.provision({
      name: 'box-1',
      image: 'i',
      snapshot: 'snap_base',
      swap: 'off',
    } as never);
    expect(runs[0]!.args[1]).toContain("/usr/local/sbin/agentbox-swap 'off'");
  });

  it('rejects a bad box.swap before creating anything billable', async () => {
    await expect(
      vercelBackend.provision({ name: 'b', image: 'i', snapshot: 's', swap: '9X' } as never),
    ).rejects.toThrow(/invalid box\.swap/);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('re-activates swap on start (a stop shut the VM down)', async () => {
    const { sb, runs } = sandboxRecordingRuns();
    mocks.get.mockResolvedValue(sb);
    await vercelBackend.start({ sandboxId: 'box-1' });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.args[1]).toContain('cat /etc/agentbox/swap-mode');
  });
});

describe('vercelBackend.snapshotExists', () => {
  it('is true only for a created snapshot', async () => {
    mocks.snapshotGet.mockResolvedValue({ status: 'created' });
    expect(await vercelBackend.snapshotExists!('snap_x')).toBe(true);
  });

  it('is false for a deleted/failed tombstone (Snapshot.get resolves it)', async () => {
    mocks.snapshotGet.mockResolvedValue({ status: 'deleted' });
    expect(await vercelBackend.snapshotExists!('snap_x')).toBe(false);
  });

  it('is false when the snapshot lookup throws', async () => {
    mocks.snapshotGet.mockRejectedValue(new Error('404 not found'));
    expect(await vercelBackend.snapshotExists!('snap_gone')).toBe(false);
  });
});

describe('buildExposedPorts', () => {
  it('returns just the base ports when no expose ports are given', () => {
    expect(buildExposedPorts(undefined)).toEqual([8080, 6080, 8788]);
    expect(buildExposedPorts([])).toEqual([8080, 6080, 8788]);
  });

  it('appends non-privileged expose ports after the base set', () => {
    expect(buildExposedPorts([3000])).toEqual([8080, 6080, 8788, 3000]);
  });

  it('drops privileged ports (<1024, which Vercel 400s) and out-of-range', () => {
    expect(buildExposedPorts([80, 443, 3000, 70000])).toEqual([8080, 6080, 8788, 3000]);
  });

  it('dedupes against the base set and itself', () => {
    expect(buildExposedPorts([8080, 6080, 3000, 3000])).toEqual([8080, 6080, 8788, 3000]);
  });

  it('never exceeds the Vercel 4-port cap', () => {
    // Base set is now [8080, 6080, 8788] (3 ports), so only one expose slot is left.
    const out = buildExposedPorts([3000, 3001, 3002, 3003]);
    expect(out.length).toBe(VERCEL_MAX_PORTS);
    expect(out).toEqual([8080, 6080, 8788, 3000]);
  });
});

describe('parseNetworkPolicy', () => {
  it('returns undefined for empty/unset (SDK default allow-all)', () => {
    expect(parseNetworkPolicy(undefined)).toBeUndefined();
    expect(parseNetworkPolicy('')).toBeUndefined();
    expect(parseNetworkPolicy('   ')).toBeUndefined();
  });

  it('passes through the allow-all / deny-all literals', () => {
    expect(parseNetworkPolicy('allow-all')).toBe('allow-all');
    expect(parseNetworkPolicy('deny-all')).toBe('deny-all');
    expect(parseNetworkPolicy(' deny-all ')).toBe('deny-all');
  });

  it('treats anything else as a comma-separated domain allowlist', () => {
    expect(parseNetworkPolicy('github.com')).toEqual({ allow: ['github.com'] });
    expect(parseNetworkPolicy('github.com, *.npmjs.org ,')).toEqual({
      allow: ['github.com', '*.npmjs.org'],
    });
  });
});

describe('parseVercelVcpus', () => {
  it('returns undefined for empty/unset (backend default applies)', () => {
    expect(parseVercelVcpus(undefined)).toBeUndefined();
    expect(parseVercelVcpus('')).toBeUndefined();
    expect(parseVercelVcpus('   ')).toBeUndefined();
  });

  it('accepts the supported vCPU counts', () => {
    expect(parseVercelVcpus('1')).toBe(1);
    expect(parseVercelVcpus('2')).toBe(2);
    expect(parseVercelVcpus(' 4 ')).toBe(4);
    expect(parseVercelVcpus('8')).toBe(8);
  });

  it('throws on unsupported counts and foreign size specs', () => {
    expect(() => parseVercelVcpus('3')).toThrow(/expected a vCPU count/);
    expect(() => parseVercelVcpus('0')).toThrow(/expected a vCPU count/);
    expect(() => parseVercelVcpus('4-8')).toThrow(/expected a vCPU count/);
    expect(() => parseVercelVcpus('cx33')).toThrow(/expected a vCPU count/);
  });

  it('names the rejected value and points at box.sizeVercel / box.size', () => {
    // A foreign generic box.size (e.g. hetzner cx33) should get an actionable
    // message: the offending value, the per-provider key, and the escape hatch.
    expect(() => parseVercelVcpus('cx33')).toThrow(/"cx33"/);
    expect(() => parseVercelVcpus('cx33')).toThrow(/box\.sizeVercel/);
    expect(() => parseVercelVcpus('cx33')).toThrow(/box\.size/);
  });
});

describe('vercelBackend.destroy — shared-snapshot protection', () => {
  // These run against an isolated HOME so the guard reads a prepared-state file
  // we control, not the developer's real one.
  const home = mkdtempSync(join(tmpdir(), 'agentbox-vercel-destroy-'));
  let savedHome: string | undefined;

  beforeEach(() => {
    savedHome = process.env.HOME;
    process.env.HOME = home;
    mkdirSync(join(home, '.agentbox'), { recursive: true });
    writeFileSync(
      join(home, '.agentbox', 'vercel-prepared.json'),
      JSON.stringify({
        schema: 2,
        base: { snapshotId: 'snap_base', createdAt: 'x' },
        variants: {
          '': { snapshotId: 'snap_base', createdAt: 'x' },
          claude: { snapshotId: 'snap_claude', createdAt: 'y' },
        },
      }),
    );
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  });

  it('does NOT delete a per-agent VARIANT the box booted from', async () => {
    // The failure this guard exists for. `sourceSnapshotId` is session-scoped
    // and can be absent on a resumed or re-fetched session, while
    // currentSnapshotId is sandbox-scoped and sticky — so the `!== source`
    // check alone lets the shared variant through, and every other claude box
    // then 410s "Snapshot expired or deleted" on its next create.
    const snapDelete = vi.fn(async () => undefined);
    const sb = fakeSandbox({ currentSnapshotId: 'snap_claude', sourceSnapshotId: undefined });
    mocks.get.mockResolvedValue(sb);
    mocks.snapshotGet.mockResolvedValue({ delete: snapDelete });

    await vercelBackend.destroy({ sandboxId: 'box-1' });
    expect(sb.delete as ReturnType<typeof vi.fn>).toHaveBeenCalled();
    expect(snapDelete).not.toHaveBeenCalled();
  });

  it('does NOT delete the base even when the source is missing', async () => {
    const snapDelete = vi.fn(async () => undefined);
    const sb = fakeSandbox({ currentSnapshotId: 'snap_base', sourceSnapshotId: undefined });
    mocks.get.mockResolvedValue(sb);
    mocks.snapshotGet.mockResolvedValue({ delete: snapDelete });

    await vercelBackend.destroy({ sandboxId: 'box-1' });
    expect(snapDelete).not.toHaveBeenCalled();
  });

  it('still purges the box its OWN snapshot', async () => {
    // The guard must not become "never delete anything" — a box's stop-time
    // auto-snapshot is exactly what destroy is meant to reap.
    const snapDelete = vi.fn(async () => undefined);
    const sb = fakeSandbox({ currentSnapshotId: 'snap_box_own', sourceSnapshotId: 'snap_claude' });
    mocks.get.mockResolvedValue(sb);
    mocks.snapshotGet.mockResolvedValue({ delete: snapDelete });

    await vercelBackend.destroy({ sandboxId: 'box-1' });
    expect(snapDelete).toHaveBeenCalled();
  });
});

describe('deleteVercelSnapshot — shared-snapshot protection', () => {
  const home = mkdtempSync(join(tmpdir(), 'agentbox-vercel-delsnap-'));
  let savedHome: string | undefined;

  beforeEach(() => {
    savedHome = process.env.HOME;
    process.env.HOME = home;
    mkdirSync(join(home, '.agentbox'), { recursive: true });
    writeFileSync(
      join(home, '.agentbox', 'vercel-prepared.json'),
      JSON.stringify({
        schema: 2,
        base: { snapshotId: 'snap_base', createdAt: 'x' },
        variants: {
          '': { snapshotId: 'snap_base', createdAt: 'x' },
          claude: { snapshotId: 'snap_claude', createdAt: 'y' },
        },
      }),
    );
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  });

  it('refuses to delete a baked variant (the `checkpoint rm` path)', async () => {
    // deleteVercelSnapshot had no guard at all: it deleted whatever id it was
    // handed. A manifest naming a shared snapshot would take the base or a
    // variant out from under every other box.
    await expect(deleteVercelSnapshot('snap_claude')).rejects.toThrow(/refusing to delete/);
  });

  it('refuses to delete the base', async () => {
    await expect(deleteVercelSnapshot('snap_base')).rejects.toThrow(/refusing to delete/);
  });

  it("allows deleting a checkpoint's own snapshot", async () => {
    const snapDelete = vi.fn(async () => undefined);
    mocks.snapshotGet.mockResolvedValue({ delete: snapDelete });
    await expect(deleteVercelSnapshot('snap_ckpt')).resolves.toBeUndefined();
    expect(snapDelete).toHaveBeenCalled();
  });
});
