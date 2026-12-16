// One-time prompts in the web UI: "Star AgentBox on GitHub?" and the offer to
// share the anonymous benchmark. Both are answered once per hub machine.
//
// - star: `~/.agentbox/star-prompt.json`, the file the CLI (`install`,
//   `self-update`) and the tray already keep, so an answer in any of them
//   settles all three on that machine. Writes keep the CLI's `installCount`.
// - bench: settled once `bench.share` is in the global config at all, on or
//   off. Answering writes it, so the sender picks it up on its next hourly tick.
//
// The clock is `~/.agentbox/hub/prompts.json` (`firstSeenAt`), written the first
// time a page asks. A deployed hub has its own files, so it asks again whatever
// the PC answered: the choice belongs to the hub.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadGlobalConfigValues, setConfigValue } from '@agentbox/config';
import type { HubPrompts } from '@agentbox/hub-api';

export const STAR_DELAY_MS = 30 * 60 * 1000;
export const BENCH_DELAY_MS = 24 * 60 * 60 * 1000;

export interface PromptFacts {
  now: number;
  firstSeenAt: number;
  starSettled: boolean;
  benchSettled: boolean;
  /** Both prompts are the hub's to answer: an owner or admin only (the gate's level for the answer). */
  canManage: boolean;
}

export function duePrompts(f: PromptFacts): HubPrompts {
  const age = f.now - f.firstSeenAt;
  const star = f.canManage && !f.starSettled && age >= STAR_DELAY_MS;
  const bench = f.canManage && !star && !f.benchSettled && age >= BENCH_DELAY_MS;
  return { star, bench };
}

interface StarFile {
  version: number;
  installCount: number;
  starred: boolean;
  answered: boolean;
}

const agentboxDir = (home: string) => join(home, '.agentbox');
const starPath = (home: string) => join(agentboxDir(home), 'star-prompt.json');
const clockPath = (home: string) => join(agentboxDir(home), 'hub', 'prompts.json');

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${String(process.pid)}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n');
  await rename(tmp, path);
}

async function readStar(home: string): Promise<StarFile> {
  const j = (await readJson(starPath(home))) ?? {};
  return {
    version: 1,
    installCount: typeof j.installCount === 'number' ? j.installCount : 0,
    starred: j.starred === true,
    answered: j.answered === true,
  };
}

/** When this hub first showed a page that asked; set on the first call. */
async function firstSeenAt(home: string, now: number): Promise<number> {
  const j = await readJson(clockPath(home));
  if (typeof j?.firstSeenAt === 'number') return j.firstSeenAt;
  await writeJson(clockPath(home), { firstSeenAt: now });
  return now;
}

async function benchSettled(): Promise<boolean> {
  return (await loadGlobalConfigValues()).bench?.share !== undefined;
}

export async function promptsFor(
  canManage: boolean,
  home = homedir(),
  now = Date.now(),
): Promise<HubPrompts> {
  const star = await readStar(home);
  return duePrompts({
    now,
    firstSeenAt: await firstSeenAt(home, now),
    starSettled: star.answered || star.starred,
    benchSettled: await benchSettled(),
    canManage,
  });
}

export async function answerStar(home = homedir()): Promise<void> {
  const star = await readStar(home);
  await writeJson(starPath(home), { ...star, answered: true });
}

export async function answerBench(yes: boolean, home = homedir()): Promise<void> {
  await setConfigValue('global', 'bench.share', yes ? 'on' : 'off', home);
}
