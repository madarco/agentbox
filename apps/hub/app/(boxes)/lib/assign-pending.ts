// Reassigns that have not finished, kept on disk (`STATE_DIR/hub/assign-pending.json`,
// box id -> what the reassign was doing). A reassign moves the owner first and
// the box's subscriptions, git identity and skills after it, so a step that
// fails leaves a box whose owner changed but which still runs in the previous
// owner's context. The record is what keeps such a box refusing attach, across
// a hub restart too, until a later reassign finishes every step.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { STATE_DIR } from '@agentbox/sandbox-core';

/** One unfinished reassign. */
export interface AssignPending {
  jobId: string;
  to: string;
  /** The owner before the reassign started; absent when it had none. */
  from?: string;
  by?: string;
  startedAt: string;
  /** Steps that finished, so a step that must run once is not repeated. */
  done: string[];
  /** The step that failed and why; absent while it runs, or when the hub stopped mid-run. */
  step?: string;
  error?: string;
  failedAt?: string;
}

export interface AssignPendingStore {
  get(boxId: string): Promise<AssignPending | undefined>;
  put(boxId: string, pending: AssignPending): Promise<void>;
  drop(boxId: string): Promise<void>;
  /** Every unfinished reassign, read once (a listing asks for all its boxes). */
  list(): Promise<Map<string, AssignPending>>;
}

/** Tests, and a backend built without a disk store. */
export function memoryAssignPendingStore(): AssignPendingStore {
  const rows = new Map<string, AssignPending>();
  return {
    get: (id) => Promise.resolve(rows.get(id)),
    put: (id, p) => {
      rows.set(id, { ...p, done: [...p.done] });
      return Promise.resolve();
    },
    drop: (id) => {
      rows.delete(id);
      return Promise.resolve();
    },
    list: () => Promise.resolve(new Map(rows)),
  };
}

export const assignPendingPath = (stateDir = STATE_DIR): string =>
  join(stateDir, 'hub', 'assign-pending.json');

type Rows = Record<string, AssignPending>;

function parse(raw: unknown): Rows {
  if (!raw || typeof raw !== 'object') return {};
  const out: Rows = {};
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue;
    const p = v as Partial<AssignPending>;
    if (typeof p.jobId !== 'string' || typeof p.to !== 'string') continue;
    out[id] = {
      jobId: p.jobId,
      to: p.to,
      ...(typeof p.from === 'string' ? { from: p.from } : {}),
      ...(typeof p.by === 'string' ? { by: p.by } : {}),
      startedAt: typeof p.startedAt === 'string' ? p.startedAt : new Date(0).toISOString(),
      done: Array.isArray(p.done) ? p.done.filter((s): s is string => typeof s === 'string') : [],
      ...(typeof p.step === 'string' ? { step: p.step } : {}),
      ...(typeof p.error === 'string' ? { error: p.error } : {}),
      ...(typeof p.failedAt === 'string' ? { failedAt: p.failedAt } : {}),
    };
  }
  return out;
}

/** The store on disk: one file, writes serialized, replaced atomically. */
export function fileAssignPendingStore(path = assignPendingPath()): AssignPendingStore {
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };
  const read = async (): Promise<Rows> => {
    try {
      return parse(JSON.parse(await readFile(path, 'utf8')));
    } catch {
      return {};
    }
  };
  const write = async (rows: Rows): Promise<void> => {
    if (Object.keys(rows).length === 0) {
      await rm(path, { force: true });
      return;
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp.${randomUUID()}`;
    await writeFile(tmp, `${JSON.stringify(rows, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, path);
  };
  return {
    get: async (id) => (await read())[id],
    list: async () => new Map(Object.entries(await read())),
    put: (id, p) =>
      serial(async () => {
        const rows = await read();
        rows[id] = p;
        await write(rows);
      }),
    drop: (id) =>
      serial(async () => {
        const rows = await read();
        if (!rows[id]) return;
        delete rows[id];
        await write(rows);
      }),
  };
}

let shared: AssignPendingStore | undefined;

/** This hub's store: one instance, so its writes stay serialized. */
export function hubAssignPending(): AssignPendingStore {
  return (shared ??= fileAssignPendingStore());
}
