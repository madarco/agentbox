import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HISTORY_BINDINGS_FILE } from '@agentbox/core';
import { CLEANUP_MOUNT_SAFE_MARKER, CLEANUP_REFUSED, cleanupCommand } from '../src/checkpoint.js';

const script = readFileSync(
  new URL('../scripts/agentbox-checkpoint-cleanup', import.meta.url),
  'utf8',
);

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ckpt-cleanup-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function put(rel: string, body = 'x'): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  return path;
}

function mountLine(mountPoint: string): string {
  return `36 35 98:0 /host ${mountPoint} rw,noatime master:1 - ext4 /dev/vda1 rw\n`;
}

function mountinfo(...mountPoints: string[]): string {
  return put('mountinfo', [mountLine('/'), ...mountPoints.map(mountLine)].join(''));
}

// The pre-commit cleanup is what keeps per-box state out of a checkpoint image.
// The history binding log is per-box (it says which sessions THIS box ran); a
// checkpoint that carried it would make every box made from it ship the source
// box's sessions. Shippers also filter by box id; this is the backstop.
describe('agentbox-checkpoint-cleanup', () => {
  it('deletes the session-history binding log', () => {
    expect(script).toContain(`rm -f /home/vscode/${HISTORY_BINDINGS_FILE}`);
  });

  it('carries the marker the host looks for', () => {
    expect(script).toContain(CLEANUP_MOUNT_SAFE_MARKER);
  });

  it('only sweeps and truncates through the mount guard', () => {
    const steps = script.slice(script.indexOf('# --- end mount guard ---'));
    expect(steps).not.toMatch(/-exec|-delete|rm -rf \/(tmp|var)/);
  });
});

// Only the guard's functions run here, against a fake tree: the whole script
// would clean the machine the tests run on.
describe('checkpoint cleanup mount guard', () => {
  const guard = /# --- mount guard [^\n]*\n([\s\S]*)# --- end mount guard ---/.exec(script)![1]!;

  function bash(body: string, ...args: string[]) {
    return spawnSync('bash', ['-c', `set +e\n${guard}\n${body}`, 'bash', ...args], {
      encoding: 'utf8',
    });
  }

  function sweep(info: string, dir = join(root, 'tmp')) {
    const r = bash(`load_mounts "$1" && sweep_dir "$2" 'claude-*'`, info, dir);
    expect(r.stderr).toBe('');
    return r.status;
  }

  it('removes scratch entries and keeps claude-* when nothing is mounted', () => {
    const file = put('tmp/scratch.txt');
    const nested = put('tmp/a dir/b/c');
    const hidden = put('tmp/.hidden/x');
    const claude = put('tmp/claude-1000/out');
    expect(sweep(mountinfo())).toBe(0);
    expect([file, nested, hidden].map(existsSync)).toEqual([false, false, false]);
    expect(existsSync(claude)).toBe(true);
  });

  it('skips an entry that contains a mount, or is one', () => {
    const head = put('tmp/work/repo/.git/HEAD');
    const direct = put('tmp/mounted/file');
    const sibling = put('tmp/work-notes/file');
    sweep(mountinfo(join(root, 'tmp/work/repo/.git'), join(root, 'tmp/mounted')));
    expect(existsSync(head)).toBe(true);
    expect(existsSync(direct)).toBe(true);
    expect(existsSync(sibling)).toBe(false);
  });

  it('matches mount points mountinfo escapes', () => {
    const rel = ['tmp/a b/.git', 'tmp/t\tab/.git', 'tmp/n\nl/.git', 'tmp/back\\slash1/.git'];
    const kept = rel.map((r) => put(`${r}/HEAD`));
    const escape = (p: string) =>
      p.replace(/[\\ \t\n]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`);
    sweep(mountinfo(...rel.map((r) => escape(join(root, r)))));
    expect(kept.map(existsSync)).toEqual(kept.map(() => true));
  });

  it('does not read glob characters in a path as a pattern', () => {
    const kept = put('tmp/[x]*/.git/HEAD');
    const gone = put('tmp/x1/file');
    sweep(mountinfo(join(root, 'tmp/[x]*/.git')));
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(gone)).toBe(false);
  });

  it('leaves a dir that is itself on a mount, and a symlinked one', () => {
    const file = put('tmp/file');
    sweep(mountinfo(join(root, 'tmp')));
    sweep(mountinfo(root));
    symlinkSync(join(root, 'tmp'), join(root, 'link'));
    sweep(mountinfo(), join(root, 'link'));
    expect(existsSync(file)).toBe(true);
  });

  it('fails closed on mounts it cannot read or parse', () => {
    const file = put('tmp/file');
    expect(sweep(join(root, 'missing'))).not.toBe(0);
    expect(sweep(put('mountinfo', ''))).not.toBe(0);
    expect(sweep(put('mountinfo', mountLine('/proc')))).not.toBe(0);
    expect(existsSync(file)).toBe(true);
  });

  it('does not select a file on a mount for truncation', () => {
    const ref = put('log/repo/.git/refs/tags/v0.1');
    const log = put('log/app.log');
    bash(
      // BSD hosts have no truncate(1).
      `truncate() { : > "$3"; }\nload_mounts "$1" && find "$2" -type f -print0 | truncate_files`,
      mountinfo(join(root, 'log/repo/.git')),
      join(root, 'log'),
    );
    expect(readFileSync(ref, 'utf8')).toBe('x');
    expect(readFileSync(log, 'utf8')).toBe('');
  });
});

describe('cleanupCommand', () => {
  function run(opts: { safe: boolean; mounts: string[] | null }) {
    const ran = join(root, 'ran');
    const path = put(
      'cleanup',
      `#!/bin/sh\n${opts.safe ? `# ${CLEANUP_MOUNT_SAFE_MARKER}\n` : ''}: > '${ran}'\n`,
    );
    chmodSync(path, 0o755);
    const info = opts.mounts ? mountinfo(...opts.mounts) : join(root, 'missing');
    const [cmd, ...args] = cleanupCommand(path, info);
    const { status } = spawnSync(cmd!, args);
    return { status, ran: existsSync(ran) };
  }

  it('runs a mount-safe script whatever is mounted', () => {
    expect(run({ safe: true, mounts: ['/tmp/repo/.git'] })).toEqual({ status: 0, ran: true });
    expect(run({ safe: true, mounts: null })).toEqual({ status: 0, ran: true });
  });

  it('runs an older script when no mount is in its way', () => {
    const mounts = ['/proc', '/workspace', '/Users/me/tmp/repo/.git', '/var/lib/docker'];
    expect(run({ safe: false, mounts })).toEqual({ status: 0, ran: true });
  });

  it.each(['/tmp', '/tmp/repo/.git', '/var/tmp/a/b', '/var/log/x', '/var', '/var/lib/apt/lists'])(
    'refuses an older script with a mount at %s',
    (mount) => {
      expect(run({ safe: false, mounts: [mount] })).toEqual({
        status: CLEANUP_REFUSED,
        ran: false,
      });
    },
  );

  it('refuses an older script when the mounts are unreadable', () => {
    expect(run({ safe: false, mounts: null })).toEqual({ status: CLEANUP_REFUSED, ran: false });
  });
});
