import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

/**
 * The real git inside a box. Every image installs the agentbox git shim at
 * `/usr/local/bin/git` (first on PATH) and leaves the distro git here, which is
 * also where the shim itself execs. For command strings the host builds and
 * runs IN the box, where the host cannot resolve the box's PATH.
 */
export const BOX_REAL_GIT = '/usr/bin/git';

/**
 * Present in the header of every version of the shim
 * (`packages/sandbox-docker/scripts/git-shim`), so boxes baked before this
 * check existed are recognised too.
 */
const SHIM_MARKER = 'agentbox `git` shim';

/** Keyed by (override, PATH): a long-lived process resolves exactly once. */
const resolved = new Map<string, string>();

/**
 * The git binary agentbox's own code spawns: never the shim. The shim gates the
 * AGENT's `push`/`pull`/`fetch`/`clone` (refusing positionals and unknown
 * flags) and catches agentbox's own trusted git too whenever that code runs in
 * a box: ctl, a relay or hub running inside a box, the repo's own tests.
 *
 * Resolved once per PATH: `AGENTBOX_REAL_GIT_PATH` (the override the shim and
 * ctl already honour), else the first `git` on PATH that is not the shim, else
 * bare `git`. On a host without the shim this is just PATH's git.
 */
export function realGit(): string {
  const key = `${process.env['AGENTBOX_REAL_GIT_PATH'] ?? ''}\0${process.env['PATH'] ?? ''}`;
  let bin = resolved.get(key);
  if (bin === undefined) {
    bin = resolveRealGit(process.env);
    resolved.set(key, bin);
  }
  return bin;
}

/** Exported for tests; production code calls the cached {@link realGit}. */
export function resolveRealGit(env: NodeJS.ProcessEnv): string {
  // Any non-empty value, as the shim takes it, so the two never diverge.
  const override = env['AGENTBOX_REAL_GIT_PATH'];
  if (override) return override;
  if (process.platform === 'win32') return 'git';
  for (const dir of (env['PATH'] ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, 'git');
    if (!isExecutableFile(candidate)) continue;
    if (isAgentboxShim(candidate)) continue;
    return candidate;
  }
  // A trimmed PATH (a supervisor unit, a hook) can hold only the shim. Bare
  // `git` would then be the shim, and a ctl direct-mode push through it
  // re-enters `agentbox-ctl git push` without end.
  if (isExecutableFile(BOX_REAL_GIT) && !isAgentboxShim(BOX_REAL_GIT)) return BOX_REAL_GIT;
  return 'git';
}

function isExecutableFile(path: string): boolean {
  try {
    const st = statSync(path);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function isAgentboxShim(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(512);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8').includes(SHIM_MARKER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
