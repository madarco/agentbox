/**
 * Boxes whose agent login must go before they run their agent again: a person
 * was removed while their box was stopped or out of reach, so the login on the
 * box's disk could not be deleted then. The mark is kept here, in one hub-side
 * file (`STATE_DIR/hub/login-clear.json`, box id -> agents), so every path that
 * brings a box back can honour it: the hub's start and resume, the attach gate,
 * and the relay, which refuses that box's credential posts (410, which a ctl
 * that knows it answers by deleting the file).
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { STATE_DIR } from '@agentbox/sandbox-core';

type Marks = Record<string, string[]>;

export const loginClearPath = (stateDir = STATE_DIR): string =>
  join(stateDir, 'hub', 'login-clear.json');

async function readMarks(path: string): Promise<Marks> {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object') return {};
    const out: Marks = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === 'string');
    }
    return out;
  } catch {
    return {};
  }
}

let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

async function writeMarks(path: string, marks: Marks): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp.${randomUUID()}`;
  await writeFile(tmp, `${JSON.stringify(marks, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

/** The agents whose login box `boxId` must lose before it runs them again. */
export async function loginClearOf(boxId: string, path = loginClearPath()): Promise<string[]> {
  return (await readMarks(path))[boxId] ?? [];
}

/** Every marked box. */
export async function loginClearMarks(path = loginClearPath()): Promise<Marks> {
  return readMarks(path);
}

export function markLoginClear(boxId: string, agent: string, path = loginClearPath()) {
  return serial(async () => {
    const marks = await readMarks(path);
    const list = marks[boxId] ?? [];
    if (list.includes(agent)) return;
    marks[boxId] = [...list, agent];
    await writeMarks(path, marks);
  });
}

/** Drop the mark of `agent` (all agents when absent) once the login is gone. */
export function dropLoginClear(boxId: string, agent?: string, path = loginClearPath()) {
  return serial(async () => {
    const marks = await readMarks(path);
    if (!marks[boxId]) return;
    const left = agent ? marks[boxId].filter((a) => a !== agent) : [];
    if (left.length > 0) marks[boxId] = left;
    else delete marks[boxId];
    await writeMarks(path, marks);
  });
}
