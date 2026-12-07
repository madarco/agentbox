/**
 * Running aggregators announce themselves with a pid file next to the env
 * files, so `agentbox-ctl mcp sync` can tell each to re-read the box's set
 * (SIGHUP) without the agent restarting.
 */
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const PREFIX = 'aggregator-';

export async function announceAggregator(
  dir: string,
  pid = process.pid,
): Promise<() => Promise<void>> {
  const path = join(dir, `${PREFIX}${String(pid)}`);
  await writeFile(path, `${String(pid)}\n`, { mode: 0o600 });
  return () => rm(path, { force: true });
}

/** Whether `pid` is still an aggregator (`agentbox-ctl mcp servers`), from its cmdline. */
export async function isAggregatorPid(pid: number): Promise<boolean> {
  const cmdline = await readFile(`/proc/${String(pid)}/cmdline`, 'utf8').catch(() => '');
  const argv = cmdline.split('\0');
  const i = argv.indexOf('mcp');
  return i >= 0 && argv[i + 1] === 'servers' && argv.some((a) => a.includes('agentbox-ctl'));
}

/**
 * SIGHUP every live aggregator; drop the pid files of dead ones. A pid is
 * signalled only while its cmdline is still an aggregator's: a file left by
 * one that was killed outright must not hit whatever process reuses its pid
 * (SIGHUP's default action ends a process). Returns how many were told.
 */
export async function signalAggregators(
  dir: string,
  kill: (pid: number, signal: NodeJS.Signals | 0) => void = (pid, sig) =>
    void process.kill(pid, sig),
  isAggregator: (pid: number) => Promise<boolean> = isAggregatorPid,
): Promise<number> {
  let told = 0;
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.startsWith(PREFIX)) continue;
    const pid = Number(name.slice(PREFIX.length));
    if (!Number.isInteger(pid) || pid <= 1 || !(await isAggregator(pid))) {
      await rm(join(dir, name), { force: true });
      continue;
    }
    try {
      kill(pid, 'SIGHUP');
      told++;
    } catch {
      await rm(join(dir, name), { force: true });
    }
  }
  return told;
}
