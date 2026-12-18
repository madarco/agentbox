import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { postRpc } from '../src/relay-rpc.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const GH_SHIM = join(REPO_ROOT, 'packages/sandbox-docker/scripts/gh-shim');
const GIT_SHIM = join(REPO_ROOT, 'packages/sandbox-docker/scripts/git-shim');

interface StubShellEnv {
  tmpDir: string;
  ctlPath: string;
  cleanup: () => void;
}

/**
 * Set up a tmpdir with a stub `agentbox-ctl` that prints `STUB: <argv>` and
 * exits 0. Returns the path to the stub so a shim test can point
 * AGENTBOX_CTL_PATH at it. Also git-inits the tmpdir on
 * `agentbox/test-branch` so the shim's `git rev-parse --abbrev-ref HEAD`
 * returns a predictable branch for the auto-injection tests.
 */
function makeStubShell(): StubShellEnv {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agentbox-shim-test-'));
  const ctlPath = join(tmpDir, 'agentbox-ctl-stub');
  writeFileSync(ctlPath, `#!/usr/bin/env bash\nprintf 'STUB: %s\\n' "$*"\nexit 0\n`, {
    mode: 0o755,
  });
  chmodSync(ctlPath, 0o755);
  // Real git init + commit so `git rev-parse --abbrev-ref HEAD` returns the
  // branch name rather than "HEAD" (which is what an unborn branch yields).
  // Author env is set explicitly so the test never depends on a global git
  // user.email/user.name being configured — under turbo's parallel run this
  // failed intermittently with "Please tell me who you are" → exit 128.
  // GIT_CONFIG_GLOBAL=/dev/null bypasses ~/.gitconfig entirely so a user's
  // commit.gpgsign (which would prompt for a passphrase on the GPG key and
  // fail in CI / pnpm test) doesn't apply to the test commit.
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'agentbox-test',
    GIT_AUTHOR_EMAIL: 'agentbox-test@example.invalid',
    GIT_COMMITTER_NAME: 'agentbox-test',
    GIT_COMMITTER_EMAIL: 'agentbox-test@example.invalid',
  };
  const init = spawnSync('git', ['init', '-q', '-b', 'agentbox/test-branch', tmpDir], {
    env,
    stdio: 'pipe',
  });
  if (init.status !== 0) {
    throw new Error(`git init failed: ${init.stderr.toString()}`);
  }
  const commit = spawnSync('git', ['-C', tmpDir, 'commit', '--allow-empty', '-qm', 'init'], {
    env,
    stdio: 'pipe',
  });
  if (commit.status !== 0) {
    throw new Error(`git commit failed: ${commit.stderr.toString()}`);
  }
  return {
    tmpDir,
    ctlPath,
    cleanup: () => {
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function runShim(
  shimPath: string,
  args: string[],
  env: StubShellEnv,
  extraEnv: Record<string, string> = {},
): { code: number; stdout: string; stderr: string } {
  const res = spawnSync('bash', [shimPath, ...args], {
    cwd: env.tmpDir,
    env: {
      ...process.env,
      AGENTBOX_CTL_PATH: env.ctlPath,
      AGENTBOX_REAL_GIT_PATH: '/usr/bin/git',
      ...extraEnv,
    },
    encoding: 'utf8',
  });
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

/**
 * Stub `git` that prints `REAL_GIT: <argv>` — lets a test prove the shim fell
 * through to the real binary instead of relaying to `agentbox-ctl`.
 */
function makeRealGitStub(env: StubShellEnv): string {
  const p = join(env.tmpDir, 'real-git-stub');
  writeFileSync(p, `#!/usr/bin/env bash\nprintf 'REAL_GIT: %s\\n' "$*"\nexit 0\n`, {
    mode: 0o755,
  });
  chmodSync(p, 0o755);
  return p;
}

describe('agentbox-ctl gh pr * wire shape', () => {
  it('postRpc body is { method: "gh.pr.view", params: { path, args } }', async () => {
    const { createServer } = await import('node:http');
    let received = '';
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString('utf8')));
      req.on('end', () => {
        received = body;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ exitCode: 0, stdout: '', stderr: '' }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const prevUrl = process.env.AGENTBOX_RELAY_URL;
    const prevTok = process.env.AGENTBOX_RELAY_TOKEN;
    process.env.AGENTBOX_RELAY_URL = `http://127.0.0.1:${String(port)}`;
    process.env.AGENTBOX_RELAY_TOKEN = 'stub';
    try {
      await postRpc('gh.pr.view', {
        path: '/workspace',
        args: ['--json', 'number,url,reviewDecision'],
      });
      const parsed = JSON.parse(received) as { method: string; params: unknown };
      expect(parsed.method).toBe('gh.pr.view');
      expect(parsed.params).toEqual({
        path: '/workspace',
        args: ['--json', 'number,url,reviewDecision'],
      });
    } finally {
      if (prevUrl === undefined) delete process.env.AGENTBOX_RELAY_URL;
      else process.env.AGENTBOX_RELAY_URL = prevUrl;
      if (prevTok === undefined) delete process.env.AGENTBOX_RELAY_TOKEN;
      else process.env.AGENTBOX_RELAY_TOKEN = prevTok;
      await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
    }
  });

  it('postRpc body is { method: "gh.repo.clone", params: { path, repo, targetPath, args } }', async () => {
    const { createServer } = await import('node:http');
    let received = '';
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString('utf8')));
      req.on('end', () => {
        received = body;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ exitCode: 0, stdout: '', stderr: '' }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const prevUrl = process.env.AGENTBOX_RELAY_URL;
    const prevTok = process.env.AGENTBOX_RELAY_TOKEN;
    process.env.AGENTBOX_RELAY_URL = `http://127.0.0.1:${String(port)}`;
    process.env.AGENTBOX_RELAY_TOKEN = 'stub';
    try {
      await postRpc('gh.repo.clone', {
        path: '/workspace',
        repo: 'foo/bar',
        targetPath: 'mydir',
        args: ['--branch', 'main', '--depth', '1'],
      });
      const parsed = JSON.parse(received) as { method: string; params: unknown };
      expect(parsed.method).toBe('gh.repo.clone');
      expect(parsed.params).toEqual({
        path: '/workspace',
        repo: 'foo/bar',
        targetPath: 'mydir',
        args: ['--branch', 'main', '--depth', '1'],
      });
    } finally {
      if (prevUrl === undefined) delete process.env.AGENTBOX_RELAY_URL;
      else process.env.AGENTBOX_RELAY_URL = prevUrl;
      if (prevTok === undefined) delete process.env.AGENTBOX_RELAY_TOKEN;
      else process.env.AGENTBOX_RELAY_TOKEN = prevTok;
      await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
    }
  });
});

describe('gh-shim: open surface + pr branch injection', () => {
  it('--version emits a sniffable "gh version" line', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['--version'], env);
      expect(out.code).toBe(0);
      expect(out.stdout).toMatch(/^gh version /);
    } finally {
      env.cleanup();
    }
  });

  it('auth status returns success without round-tripping the relay', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['auth', 'status'], env);
      expect(out.code).toBe(0);
      expect(out.stdout).not.toContain('STUB:');
    } finally {
      env.cleanup();
    }
  });

  // Issue #304: the shim used to reject every subcommand it had not been
  // taught, so "implement GitHub issue <link>" died at `gh issue`. The surface
  // is open now; policy lives host-side.
  it.each([
    [['issue', 'list'], 'STUB: gh exec -- issue list'],
    [['issue', 'view', '304'], 'STUB: gh exec -- issue view 304'],
    [['issue', 'create', '--title', 'T'], 'STUB: gh exec -- issue create --title T'],
    [['search', 'issues', 'flaky'], 'STUB: gh exec -- search issues flaky'],
    [['release', 'list'], 'STUB: gh exec -- release list'],
    [['run', 'watch', '5'], 'STUB: gh exec -- run watch 5'],
    [['label', 'list'], 'STUB: gh exec -- label list'],
  ])('forwards gh %s', (argv, expected) => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, argv as string[], env);
      expect(out.code).toBe(0);
      expect(out.stdout.trim()).toBe(expected);
    } finally {
      env.cleanup();
    }
  });

  // Flags are forwarded verbatim too — the shim no longer second-guesses
  // which ones a subcommand accepts.
  it('forwards flags it has never heard of', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', 'view', '7', '--comments'], env);
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('--comments');
    } finally {
      env.cleanup();
    }
  });

  // ...including the ones the relay refuses. Rejecting here too would only
  // duplicate the boundary in a place that is easy to bypass.
  it('forwards gh api --input and lets the relay refuse it', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['api', 'repos/o/r/issues', '--input', 'f.json'], env);
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('--input f.json');
    } finally {
      env.cleanup();
    }
  });

  it('forwards gh auth token so the relay can refuse it by policy', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['auth', 'token'], env);
      expect(out.stdout).toContain('STUB: gh exec -- auth token');
    } finally {
      env.cleanup();
    }
  });

  // Branch injection is the shim's real job: the host's gh runs in the HOST
  // checkout, so a bare `gh pr view` would report on the host's branch.
  it('pr view with no positional injects the current branch', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', 'view'], env);
      expect(out.code).toBe(0);
      expect(out.stdout.trim()).toBe('STUB: gh exec -- pr view agentbox/test-branch');
    } finally {
      env.cleanup();
    }
  });

  it('pr view with explicit positional leaves it alone', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', 'view', '42'], env);
      expect(out.stdout.trim()).toBe('STUB: gh exec -- pr view 42');
    } finally {
      env.cleanup();
    }
  });

  // Regression: the JSON field list is a flag VALUE, not a positional. Reading
  // it as one skipped injection and made PR-badge lookups report "no PR".
  it('pr view --json passes the field list AND still injects branch', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', 'view', '--json', 'number,url'], env);
      expect(out.stdout.trim()).toBe(
        'STUB: gh exec -- pr view agentbox/test-branch --json number,url',
      );
    } finally {
      env.cleanup();
    }
  });

  it('pr comment --body still injects branch as the positional ref', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', 'comment', '--body', 'hi'], env);
      expect(out.stdout.trim()).toBe('STUB: gh exec -- pr comment agentbox/test-branch --body hi');
    } finally {
      env.cleanup();
    }
  });

  it('pr list auto-injects --head <branch>', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', 'list'], env);
      expect(out.stdout.trim()).toBe('STUB: gh exec -- pr list --head agentbox/test-branch');
    } finally {
      env.cleanup();
    }
  });

  it('pr diff with no positional injects the current branch', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', 'diff'], env);
      expect(out.stdout.trim()).toBe('STUB: gh exec -- pr diff agentbox/test-branch');
    } finally {
      env.cleanup();
    }
  });

  // `pr create` takes its ref as `--head`, which the RELAY injects from the
  // box's sanctioned branch — the shim must not guess at it here.
  // Reported by review: --jq/--template values start with `.` or `{`, which
  // read as a positional ref if not consumed — injection was then skipped and
  // the host resolved against its own checkout.
  it('pr view --jq still injects the branch', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', 'view', '--jq', '.title'], env);
      expect(out.stdout.trim()).toBe('STUB: gh exec -- pr view agentbox/test-branch --jq .title');
    } finally {
      env.cleanup();
    }
  });

  it('pr view --template still injects the branch', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', 'view', '--template', '{{.title}}'], env);
      expect(out.stdout).toContain('pr view agentbox/test-branch --template');
    } finally {
      env.cleanup();
    }
  });

  // Reported by review: `--comment` takes a string for `pr close` but is a
  // BOOLEAN for `pr review`. Treating it as value-taking everywhere made
  // `pr review --comment --body "lgtm"` swallow `--body`, read `lgtm` as the
  // ref, and skip injection — so the review landed on the HOST's branch.
  it('pr review --comment --body still injects the branch', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', 'review', '--comment', '--body', 'lgtm'], env);
      expect(out.stdout.trim()).toBe(
        'STUB: gh exec -- pr review agentbox/test-branch --comment --body lgtm',
      );
    } finally {
      env.cleanup();
    }
  });

  it('pr close --comment <text> treats the text as the flag value, not the ref', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', 'close', '--comment', 'done here'], env);
      expect(out.stdout.trim()).toBe(
        'STUB: gh exec -- pr close agentbox/test-branch --comment done here',
      );
    } finally {
      env.cleanup();
    }
  });

  // Reported by review: making the flag list per-op dropped ones the shared
  // list had, so their values were read as the PR ref and injection was
  // skipped. This table is transcribed from `gh pr <op> --help`; each case is
  // a flag whose VALUE would otherwise look like a ref.
  it.each([
    [['pr', 'merge', '--subject', 'Release v2'], 'pr merge agentbox/test-branch --subject'],
    [['pr', 'merge', '-t', 'Release v2'], 'pr merge agentbox/test-branch -t'],
    [['pr', 'reopen', '--comment', 'reopening'], 'pr reopen agentbox/test-branch --comment'],
    [['pr', 'reopen', '-c', 'reopening'], 'pr reopen agentbox/test-branch -c'],
    [['pr', 'close', '-c', 'done'], 'pr close agentbox/test-branch -c'],
    [['pr', 'comment', '-b', 'hi'], 'pr comment agentbox/test-branch -b'],
    [['pr', 'comment', '--attach', 'shot.png'], 'pr comment agentbox/test-branch --attach'],
    [['pr', 'review', '--attach', 'shot.png'], 'pr review agentbox/test-branch --attach'],
    [['pr', 'merge', '--author-email', 'a@b.c'], 'pr merge agentbox/test-branch --author-email'],
    [['pr', 'checks', '--template', '{{.x}}'], 'pr checks agentbox/test-branch --template'],
    [['pr', 'diff', '--color', 'always'], 'pr diff agentbox/test-branch --color'],
    [['pr', 'diff', '-e', '*.lock'], 'pr diff agentbox/test-branch -e'],
    [['pr', 'checks', '--interval', '10'], 'pr checks agentbox/test-branch --interval'],
    [['pr', 'checks', '-i', '10'], 'pr checks agentbox/test-branch -i'],
    [['pr', 'list', '--limit', '5'], 'pr list'],
    [['pr', 'merge', '--match-head-commit', 'abc123'], 'pr merge agentbox/test-branch --match'],
  ])('injects the branch for %s', (argv, expected) => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, argv as string[], env);
      expect(out.stdout).toContain(expected);
    } finally {
      env.cleanup();
    }
  });

  // ...and the booleans must NOT swallow the flag that follows them.
  it.each([
    [['pr', 'review', '--approve'], 'pr review agentbox/test-branch --approve'],
    [['pr', 'merge', '--squash'], 'pr merge agentbox/test-branch --squash'],
    [['pr', 'close', '--delete-branch'], 'pr close agentbox/test-branch --delete-branch'],
    [['pr', 'checks', '--required'], 'pr checks agentbox/test-branch --required'],
    [['pr', 'checks', '--watch'], 'pr checks agentbox/test-branch --watch'],
    // `-e` is --editor (boolean) on comment but --exclude (value) on diff.
    [['pr', 'comment', '-e'], 'pr comment agentbox/test-branch -e'],
    [['pr', 'merge', '--admin'], 'pr merge agentbox/test-branch --admin'],
  ])('treats %s as a boolean and still injects', (argv, expected) => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, argv as string[], env);
      expect(out.stdout).toContain(expected);
    } finally {
      env.cleanup();
    }
  });

  it('pr create is forwarded without a positional branch', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', 'create', '--fill'], env);
      expect(out.stdout.trim()).toBe('STUB: gh exec -- pr create --fill');
    } finally {
      env.cleanup();
    }
  });

  it('repo clone requires a positional repo', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['repo', 'clone'], env);
      expect(out.code).toBe(2);
      expect(out.stderr).toMatch(/requires a positional/);
    } finally {
      env.cleanup();
    }
  });

  it('repo clone accepts repo + --branch + --depth, with no `--` separator', () => {
    // Regression: the prior implementation passed `gh repo clone -- <repo>
    // --branch X` to the ctl. Commander treats `--` as end-of-options and
    // every flag after it as a positional, so the ctl's `--branch <name>`
    // option never saw the value — the clone went to the wrong branch and
    // the host's `gh` ran with stale defaults. Now we split positionals
    // from flags and emit them in commander-friendly order (positionals
    // first), no `--` in the middle.
    const env = makeStubShell();
    try {
      const out = runShim(
        GH_SHIM,
        ['repo', 'clone', 'foo/bar', 'mydir', '--branch', 'main', '--depth', '1'],
        env,
      );
      expect(out.code).toBe(0);
      expect(out.stdout.trim()).toBe('STUB: gh repo clone foo/bar mydir --branch main --depth 1');
      // Critically: NO `--` separator anywhere in the ctl invocation.
      expect(out.stdout).not.toContain(' -- ');
    } finally {
      env.cleanup();
    }
  });

  it('repo clone with just a repo (no dir) emits clean ctl invocation', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['repo', 'clone', 'foo/bar'], env);
      expect(out.code).toBe(0);
      expect(out.stdout.trim()).toBe('STUB: gh repo clone foo/bar');
    } finally {
      env.cleanup();
    }
  });

  it('repo clone rejects extra positionals', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['repo', 'clone', 'foo/bar', 'mydir', 'extra'], env);
      expect(out.code).toBe(2);
      expect(out.stderr).toMatch(/too many positionals/);
    } finally {
      env.cleanup();
    }
  });
});

/**
 * The shim's per-op value-taking flag map is transcribed from `gh pr <op>
 * --help`, and a wrong entry silently breaks branch injection — a flag's value
 * gets read as the PR ref, and the op runs against the HOST's checkout. That
 * has been missed by hand twice, so derive the truth from the installed gh and
 * compare.
 *
 * Skipped when gh is absent (CI), and it reads the LOCAL gh, so a newer gh
 * that adds a flag shows up here as a failure the maintainer can act on rather
 * than as a silent drift.
 */
const hasGh = (() => {
  try {
    return spawnSync('gh', ['--version'], { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasGh)('gh-shim value-flag map matches the installed gh', () => {
  /** Value-taking flags gh reports for `pr <op>`: a flag followed by a type word. */
  function realValueFlags(op: string): Set<string> {
    const help = spawnSync('gh', ['pr', op, '--help'], { encoding: 'utf8' }).stdout ?? '';
    const flags = new Set<string>();
    for (const raw of help.split('\n')) {
      // gh separates the optional TYPE word from the flag by a SINGLE space,
      // and the description by two or more:
      //   "  -t, --subject text      Subject text ..."  -> value-taking
      //   "  -d, --delete-branch     Delete the ..."    -> boolean
      const m = /^\s+(?:(-\w), )?(--[\w-]+)(?: (\S+))?\s{2,}\S/.exec(raw);
      if (!m) continue;
      if (!m[3]) continue; // no type word => boolean
      const short = m[1];
      const long = m[2];
      if (short) flags.add(short);
      if (long) flags.add(long);
    }
    return flags;
  }

  /** What the shim would consume, by probing it with `<flag> SENTINEL`. */
  function shimConsumes(op: string, flag: string): boolean {
    const env = makeStubShell();
    try {
      const out = runShim(GH_SHIM, ['pr', op, flag, 'SENTINEL'], env);
      // If the flag's value was consumed, no positional was found and the
      // branch got injected.
      return out.stdout.includes('agentbox/test-branch');
    } finally {
      env.cleanup();
    }
  }

  it.each(['view', 'checks', 'diff', 'comment', 'review', 'merge', 'close', 'reopen'])(
    'pr %s consumes every value-taking flag gh declares',
    (op) => {
      const missed = [...realValueFlags(op)]
        .filter((f) => f !== '--repo' && f !== '-R')
        .filter((f) => !shimConsumes(op, f));
      expect(missed, `pr ${op}: shim does not consume ${missed.join(', ')}`).toEqual([]);
    },
  );
});

describe('git-shim arg whitelist + passthrough', () => {
  it('push with no args forwards to ctl', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['push'], env);
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('STUB: git push --');
    } finally {
      env.cleanup();
    }
  });

  it('push --force-with-lease is allowed', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['push', '--force-with-lease'], env);
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('--force-with-lease');
    } finally {
      env.cleanup();
    }
  });

  it('push --quiet --dry-run is allowed', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['push', '--quiet', '--dry-run'], env);
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('STUB: git push -- --quiet --dry-run');
    } finally {
      env.cleanup();
    }
  });

  it.each([['--mirror'], ['--delete'], ['--prune'], ['--force']])(
    'push %s is rejected (destructive on the remote)',
    (flag) => {
      const env = makeStubShell();
      try {
        const out = runShim(GIT_SHIM, ['push', flag], env);
        expect(out.code).toBe(2);
        expect(out.stderr).toMatch(new RegExp(`unsupported flag '${flag}'`));
      } finally {
        env.cleanup();
      }
    },
  );

  it('push origin main is rejected (positional refspec)', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['push', 'origin', 'main'], env);
      expect(out.code).toBe(2);
      expect(out.stderr).toMatch(/positional 'origin' not allowed/);
    } finally {
      env.cleanup();
    }
  });

  // Regression: `git fetch --quiet` used to exit 2, killing user scripts under
  // `set -e`. --prune was the only flag fetch accepted.
  it('fetch --quiet is allowed', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['fetch', '--quiet'], env);
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('STUB: git fetch -- --quiet');
    } finally {
      env.cleanup();
    }
  });

  it('fetch --prune --quiet forwards both flags', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['fetch', '--prune', '--quiet'], env);
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('STUB: git fetch -- --prune --quiet');
    } finally {
      env.cleanup();
    }
  });

  it('pull --ff-only is allowed', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['pull', '--ff-only'], env);
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('STUB: git pull -- --ff-only');
    } finally {
      env.cleanup();
    }
  });

  it('fetch --all is rejected (the relay always passes a remote+branch)', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['fetch', '--all'], env);
      expect(out.code).toBe(2);
      expect(out.stderr).toMatch(/unsupported flag '--all'/);
    } finally {
      env.cleanup();
    }
  });

  // The two halves of the value-less invariant: a flag that takes a value can't
  // be smuggled in glued (regex is exact-match) or split (the value reads as a
  // positional). This is what keeps --upload-pack= and friends out for free.
  it('fetch --upload-pack=/bin/sh is rejected (glued value)', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['fetch', '--upload-pack=/bin/sh'], env);
      expect(out.code).toBe(2);
      expect(out.stderr).toMatch(/unsupported flag '--upload-pack=\/bin\/sh'/);
    } finally {
      env.cleanup();
    }
  });

  it('fetch --depth 1 is rejected (off-list flag)', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['fetch', '--depth', '1'], env);
      expect(out.code).toBe(2);
      expect(out.stderr).toMatch(/unsupported flag '--depth'/);
    } finally {
      env.cleanup();
    }
  });

  it('a value after an allowed fetch flag is rejected as a positional', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['fetch', '--prune', '1'], env);
      expect(out.code).toBe(2);
      expect(out.stderr).toMatch(/positional '1' not allowed/);
    } finally {
      env.cleanup();
    }
  });

  it('clone --recurse-submodules is rejected', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['clone', '--recurse-submodules', 'https://x/y.git'], env);
      expect(out.code).toBe(2);
      expect(out.stderr).toMatch(/unsupported flag '--recurse-submodules'/);
    } finally {
      env.cleanup();
    }
  });

  // A local clone touches no credentials, so it must bypass the relay entirely
  // — flag gate included. This is the exact call agentbox's own cloud workspace
  // seeding makes, which is what lets `create --provider <cloud>` run in a box.
  it('clone from file:// falls through to real git with --no-checkout intact', () => {
    const env = makeStubShell();
    try {
      const realGit = makeRealGitStub(env);
      const out = runShim(
        GIT_SHIM,
        ['clone', '--no-checkout', '--quiet', '--depth=200', 'file:///workspace', '/tmp/clone'],
        env,
        { AGENTBOX_REAL_GIT_PATH: realGit },
      );
      expect(out.code).toBe(0);
      expect(out.stdout).toContain(
        'REAL_GIT: clone --no-checkout --quiet --depth=200 file:///workspace /tmp/clone',
      );
      expect(out.stdout).not.toContain('STUB:');
    } finally {
      env.cleanup();
    }
  });

  it('clone from an absolute path falls through to real git', () => {
    const env = makeStubShell();
    try {
      const realGit = makeRealGitStub(env);
      const out = runShim(GIT_SHIM, ['clone', '/srv/repo.git'], env, {
        AGENTBOX_REAL_GIT_PATH: realGit,
      });
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('REAL_GIT: clone /srv/repo.git');
    } finally {
      env.cleanup();
    }
  });

  // `--branch <val>` consumes its value, so the source scan must not mistake a
  // branch name for the clone source and wrongly fall through.
  it('clone --branch <name> from a remote still relays to ctl', () => {
    const env = makeStubShell();
    try {
      const realGit = makeRealGitStub(env);
      const out = runShim(GIT_SHIM, ['clone', '--branch', 'main', 'https://x/y.git'], env, {
        AGENTBOX_REAL_GIT_PATH: realGit,
      });
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('STUB: git clone https://x/y.git --branch main');
      expect(out.stdout).not.toContain('REAL_GIT:');
    } finally {
      env.cleanup();
    }
  });

  // The fall-through must not become a hole: a real remote keeps the flag gate.
  it('clone --no-checkout from a remote url is still rejected', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['clone', '--no-checkout', 'https://x/y.git'], env);
      expect(out.code).toBe(2);
      expect(out.stderr).toMatch(/unsupported flag '--no-checkout'/);
    } finally {
      env.cleanup();
    }
  });

  // Options we don't model also take a value. If the scan guessed flag arity,
  // that value would read as the clone source and hand real git a REMOTE clone,
  // slipping the relay and the whitelist. Classify every token instead.
  it.each([
    ['--reference', '/tmp/ref'],
    ['--separate-git-dir', '/tmp/gitdir'],
    ['--upload-pack', '/usr/bin/git-upload-pack'],
    ['--reference-if-able', '/tmp/ref'],
  ])('clone %s <path> before a remote url does not bypass the gate', (flag, value) => {
    const env = makeStubShell();
    try {
      const realGit = makeRealGitStub(env);
      const out = runShim(GIT_SHIM, ['clone', flag, value, 'https://github.com/x/y.git'], env, {
        AGENTBOX_REAL_GIT_PATH: realGit,
      });
      expect(out.code).toBe(2);
      expect(out.stderr).toMatch(/unsupported flag/);
      expect(out.stdout).not.toContain('REAL_GIT:');
      expect(out.stdout).not.toContain('STUB:');
    } finally {
      env.cleanup();
    }
  });

  // scp-style and ssh:// remotes must not be mistaken for local paths either.
  it.each([['git@github.com:owner/name.git'], ['ssh://git@host/owner/name.git']])(
    'clone %s is treated as remote, not local',
    (url) => {
      const env = makeStubShell();
      try {
        const realGit = makeRealGitStub(env);
        const out = runShim(GIT_SHIM, ['clone', url, '/tmp/dest'], env, {
          AGENTBOX_REAL_GIT_PATH: realGit,
        });
        expect(out.stdout).not.toContain('REAL_GIT:');
      } finally {
        env.cleanup();
      }
    },
  );

  // Ambiguous/unrecognized source (no local token at all) ⇒ gate, not real git.
  it('clone of a bare remote name falls to the gate, not real git', () => {
    const env = makeStubShell();
    try {
      const realGit = makeRealGitStub(env);
      const out = runShim(GIT_SHIM, ['clone', 'myremote'], env, {
        AGENTBOX_REAL_GIT_PATH: realGit,
      });
      expect(out.stdout).not.toContain('REAL_GIT:');
      expect(out.stdout).toContain('STUB: git clone myremote');
    } finally {
      env.cleanup();
    }
  });

  it('clone of owner/name shorthand still relays to ctl', () => {
    const env = makeStubShell();
    try {
      const realGit = makeRealGitStub(env);
      const out = runShim(GIT_SHIM, ['clone', 'owner/name', '/abs/dest'], env, {
        AGENTBOX_REAL_GIT_PATH: realGit,
      });
      expect(out.code).toBe(0);
      expect(out.stdout).toContain('STUB: git clone owner/name /abs/dest');
      expect(out.stdout).not.toContain('REAL_GIT:');
    } finally {
      env.cleanup();
    }
  });

  it('clone with no url is rejected', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['clone'], env);
      expect(out.code).toBe(2);
      expect(out.stderr).toMatch(/requires a positional <url>/);
    } finally {
      env.cleanup();
    }
  });

  it('clone url + dir + --branch + --depth lands in ctl call shape', () => {
    const env = makeStubShell();
    try {
      const out = runShim(
        GIT_SHIM,
        ['clone', '--branch', 'main', '--depth', '1', 'https://github.com/x/y.git', 'mytarget'],
        env,
      );
      expect(out.code).toBe(0);
      expect(out.stdout).toContain(
        'git clone https://github.com/x/y.git mytarget --branch main --depth 1',
      );
    } finally {
      env.cleanup();
    }
  });

  describe('git -C <dir>', () => {
    /** A ctl stub that also prints the directory it was started in. */
    function cwdStub(env: StubShellEnv): string {
      const p = join(env.tmpDir, 'ctl-cwd-stub');
      writeFileSync(
        p,
        `#!/usr/bin/env bash\nprintf 'STUB: %s\\nCWD: %s\\n' "$*" "$PWD"\nexit 0\n`,
        {
          mode: 0o755,
        },
      );
      chmodSync(p, 0o755);
      return p;
    }

    it('push runs ctl inside <dir>, with the usual argv', () => {
      const env = makeStubShell();
      try {
        mkdirSync(join(env.tmpDir, 'web'));
        const out = runShim(GIT_SHIM, ['-C', 'web', 'push', '--tags'], env, {
          AGENTBOX_CTL_PATH: cwdStub(env),
        });
        expect(out.code).toBe(0);
        expect(out.stdout).toContain('STUB: git push -- --tags');
        expect(out.stdout).toContain(`CWD: ${join(env.tmpDir, 'web')}`);
      } finally {
        env.cleanup();
      }
    });

    it('repeated -C is cumulative, like git', () => {
      const env = makeStubShell();
      try {
        mkdirSync(join(env.tmpDir, 'a', 'b'), { recursive: true });
        const out = runShim(GIT_SHIM, ['-C', 'a', '-C', 'b', 'fetch'], env, {
          AGENTBOX_CTL_PATH: cwdStub(env),
        });
        expect(out.code).toBe(0);
        expect(out.stdout).toContain(`CWD: ${join(env.tmpDir, 'a', 'b')}`);
      } finally {
        env.cleanup();
      }
    });

    it('still applies the flag whitelist after -C', () => {
      const env = makeStubShell();
      try {
        mkdirSync(join(env.tmpDir, 'web'));
        const out = runShim(GIT_SHIM, ['-C', 'web', 'push', 'origin', 'main'], env);
        expect(out.code).toBe(2);
        expect(out.stderr).toMatch(/positional 'origin' not allowed/);
      } finally {
        env.cleanup();
      }
    });

    it('a missing dir fails like git does', () => {
      const env = makeStubShell();
      try {
        const out = runShim(GIT_SHIM, ['-C', 'nope', 'pull'], env);
        expect(out.code).toBe(128);
        expect(out.stderr).toBe("fatal: cannot change to 'nope': No such file or directory\n");
      } finally {
        env.cleanup();
      }
    });

    it('any other subcommand reaches the real git with the argv untouched', () => {
      const env = makeStubShell();
      try {
        const realGit = makeRealGitStub(env);
        const out = runShim(GIT_SHIM, ['-C', 'web', 'status', '-s'], env, {
          AGENTBOX_REAL_GIT_PATH: realGit,
        });
        expect(out.code).toBe(0);
        expect(out.stdout).toBe('REAL_GIT: -C web status -s\n');
      } finally {
        env.cleanup();
      }
    });
  });

  it('status falls through to real /usr/bin/git', () => {
    const env = makeStubShell();
    try {
      const out = runShim(GIT_SHIM, ['status'], env);
      expect(out.code).toBe(0);
      expect(out.stdout).toMatch(/On branch agentbox\/test-branch/);
    } finally {
      env.cleanup();
    }
  });
});
