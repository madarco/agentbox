// Removing a person from the hub (D5): one job of steps that cuts their access,
// deletes their subscriptions and the logins in boxes, drops their GitHub link,
// and stops their boxes and managers, leaving them unassigned. Never deletes the
// user row (it is deactivated) and never destroys a box.
//
// Each step lists what it will touch before anything runs (the preview, and the
// job's snapshot: a retry works on the same list, so it never reaches something
// the person got after a re-invite). An item that cannot be done now (a box that
// is not reachable) is `retry`; the job keeps going and a later run retries only
// those. The job is a file per person, so a hub restart resumes it. It ends
// waiting for the shared hub keys to be rotated, which only the operator can do.
//
// A domain adds its step with `registerRemovalStep`, the way the reassign job
// takes steps (`(boxes)/lib/assign.ts`).
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { apiError, type Removal, type RemovalItem, type RemovalStep } from '@agentbox/hub-api';

/** The person being removed, as it stood when the removal started. */
export interface RemovalTarget {
  userId: string;
  memberId: string;
  organizationId: string;
  name: string;
  email: string;
  /** They are leaving (not removed by someone else). */
  self?: boolean;
  /**
   * Their role when the removal started. Only an owner or admin can have held
   * the shared hub keys, so only their removal waits on a rotation. Absent on a
   * record from before roles: it waits, as it always did.
   */
  role?: 'owner' | 'admin' | 'member';
  /**
   * The hub's first owner when the removal started. Rows with no owner are the
   * first owner's (`accountOwnedBy`), so when the person IS the first owner,
   * those are theirs too. Kept here because dropping the membership changes it.
   */
  firstOwnerId: string | null;
  /**
   * The accounts they owned when the removal started (agent -> ids), so a step
   * planned again later (after the subscriptions are deleted) still knows them.
   */
  ownedAccounts?: Record<string, string[]>;
}

export interface PlannedItem {
  id: string;
  label: string;
  /** Listed only (for example an account that cannot be traced to anyone). */
  skipped?: string;
  /** On a run: `retry` when an earlier run could not finish it. */
  previous?: 'pending' | 'retry';
}

/** What doing one item came to. A throw is a `retry` with the error. */
export type ItemOutcome = void | string | { retry: string } | { skipped: string };

export interface RemovalRunOptions {
  /** Start a stopped cloud box to clear a login on its disk. */
  wake: boolean;
}

export interface RemovalStepDef {
  name: string;
  title: string;
  /** Where it runs among the others (lower first). */
  order: number;
  /** Listed for the remover; nothing is changed. */
  notice?: boolean;
  /** Said in the preview and the job (what the hub cannot do, for one). */
  notes?: string[];
  plan(t: RemovalTarget): Promise<PlannedItem[]>;
  run?(t: RemovalTarget, item: PlannedItem, opts: RemovalRunOptions): Promise<ItemOutcome>;
}

const STEPS: RemovalStepDef[] = [];

export function registerRemovalStep(step: RemovalStepDef): void {
  if (STEPS.some((s) => s.name === step.name)) throw new Error(`removal step ${step.name} twice`);
  STEPS.push(step);
  STEPS.sort((a, b) => a.order - b.order);
}

export function removalSteps(): readonly RemovalStepDef[] {
  return STEPS;
}

/** The job as kept on disk. */
export interface RemovalRecord {
  target: RemovalTarget;
  self: boolean;
  by?: string;
  status: Exclude<Removal['status'], 'preview'>;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  /** A hash of the shared hub keys at the start; null when this hub has none. */
  keysAtStart: string | null;
  /** Closed unfinished because the person was invited back. */
  superseded?: boolean;
  steps: RemovalStep[];
}

export interface RemovalStore {
  read(userId: string): Promise<RemovalRecord | null>;
  list(): Promise<RemovalRecord[]>;
  write(rec: RemovalRecord): Promise<void>;
  remove(userId: string): Promise<void>;
}

export interface RemovalDeps {
  store: RemovalStore;
  /** A hash of the hub keys this process runs with, or null when it has none. */
  keysFingerprint(): string | null;
  /** The command the remover runs to rotate them. */
  rotateCommand?: string;
  /** Tell clients something changed (SSE). */
  notify?(): void;
  log?(line: string): void;
  now?(): number;
  /** Steps to run; default the registered ones. */
  steps?: () => readonly RemovalStepDef[];
  /** Fill what the target must remember from the start (its accounts). */
  snapshot?(t: RemovalTarget): Promise<RemovalTarget>;
}

/** A newer removal of the same person, or their re-invite, took over: this run stops. */
class Superseded extends Error {}

/**
 * The one error that ends a removal: the access step refused before changing
 * anything (the last owner). An `apiError('conflict')` the caller answers with,
 * marked by a plain property so it is recognised across bundles. Every other
 * throw from any step, the access step included, is a `retry`.
 */
export function removalRefusal(message: string): Error {
  return Object.assign(apiError('conflict', message), { removalRefused: true as const });
}

export function isRemovalRefusal(err: unknown): boolean {
  return Boolean(
    err && typeof err === 'object' && (err as { removalRefused?: unknown }).removalRefused === true,
  );
}

/** The access step refused before changing anything (the last owner). */
class AccessRefused extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

export class RemovalConflictError extends Error {}

export type RemovalResult =
  | { ok: true; removal: Removal }
  | { ok: false; code: 'conflict' | 'not_found' | 'invalid_request' | 'forbidden'; error: string };

/**
 * The hub backend's removal methods. Results, not throws: the procedures run in
 * Next's bundle and the backend in the server's, so an error class would not
 * survive the crossing.
 */
export interface RemovalSlice {
  removalPreview(t: RemovalTarget, self: boolean): Promise<Removal>;
  startRemoval(
    t: RemovalTarget,
    who: { self: boolean; by?: string | null },
  ): Promise<RemovalResult>;
  retryRemoval(userId: string, opts?: { wake?: boolean }): Promise<RemovalResult>;
  getRemoval(userId: string): Promise<Removal | null>;
  removalByMember(memberId: string): Promise<RemovalTarget | null>;
  /** The organization `userId` was removed from, or null when no removal names them. */
  removedFrom(userId: string): Promise<string | null>;
  unfinishedRemovals(organizationId: string): Promise<Removal[]>;
  /** The person was invited back: close an unfinished removal of theirs. */
  supersedeRemoval(userId: string): Promise<void>;
  confirmRemovalRotation(userId: string): Promise<RemovalResult>;
  sweepRemovals(): Promise<void>;
}

const RESULT_CODES = ['conflict', 'not_found', 'invalid_request', 'forbidden'] as const;

/** A throw as a result: its own code when it carries one (an `apiError`), else a conflict. */
export function removalFailure(err: unknown): Extract<RemovalResult, { ok: false }> {
  const code = (err as { code?: unknown } | null)?.code;
  return {
    ok: false,
    code: RESULT_CODES.find((c) => c === code) ?? 'conflict',
    error: err instanceof Error ? err.message : String(err),
  };
}

const ROTATE_NOTE =
  'Anyone who held the shared hub keys (the API key and the admin token) can still use them: rotate them, then confirm.';

/**
 * Whether `t` could have held the shared hub keys. No route hands them out: a
 * PC enrolled with `agentbox hub login` holds only its own device token (the
 * access step revokes it), and a box gets a relay token. They live in the
 * `control-plane.env` of whoever set the hub up or deployed it, which is an
 * owner's or an admin's job. A record from before roles counts as one that could.
 */
export function couldHoldHubKeys(t: Pick<RemovalTarget, 'role'>): boolean {
  return t.role === undefined || t.role === 'owner' || t.role === 'admin';
}

/** For a member: the keys were never theirs to read, so nothing waits on them. */
const memberKeysNote = (rotate: string | undefined): string =>
  'As a member they could not read the shared hub keys from the hub (their computers held only their own device tokens, revoked above), so the removal does not wait on a rotation.' +
  (rotate
    ? ` If you gave them ~/.agentbox/control-plane yourself, rotate the keys: \`${rotate}\`.`
    : '');

export function createRemovalBackend(deps: RemovalDeps) {
  const now = (): number => (deps.now ? deps.now() : Date.now());
  const iso = (): string => new Date(now()).toISOString();
  const steps = (): readonly RemovalStepDef[] => (deps.steps ? deps.steps() : STEPS);
  const running = new Map<string, Promise<void>>();
  const log = (line: string): void => deps.log?.(`[removal] ${line}`);

  /** `keys`: the hub has shared keys; `holder`: the person could have held them. */
  function notesOf(defs: readonly RemovalStepDef[], keys: boolean, holder: boolean): string[] {
    const out = defs.flatMap((d) => d.notes ?? []);
    if (keys) out.push(holder ? ROTATE_NOTE : memberKeysNote(deps.rotateCommand));
    return out;
  }

  async function planStep(def: RemovalStepDef, t: RemovalTarget): Promise<RemovalStep> {
    const base = { name: def.name, title: def.title };
    try {
      const items: RemovalItem[] = (await def.plan(t)).map((i) => ({
        id: i.id,
        label: i.label,
        status: i.skipped ? 'skipped' : 'pending',
        ...(i.skipped ? { note: i.skipped } : {}),
      }));
      return { ...base, status: def.notice ? 'notice' : 'pending', items };
    } catch (err) {
      return {
        ...base,
        status: def.notice ? 'notice' : 'retry',
        note: `could not list what to do: ${errText(err)}`,
        items: [],
      };
    }
  }

  function view(rec: RemovalRecord): Removal {
    const defs = steps();
    return {
      memberId: rec.target.memberId,
      userId: rec.target.userId,
      name: rec.target.name,
      email: rec.target.email,
      self: rec.self,
      ...(rec.by ? { by: rec.by } : {}),
      status: rec.status,
      startedAt: rec.startedAt,
      updatedAt: rec.updatedAt,
      ...(rec.finishedAt ? { finishedAt: rec.finishedAt } : {}),
      steps: rec.steps.map((s) => ({ ...s, items: s.items.map((i) => ({ ...i })) })),
      ...(rec.keysAtStart && deps.rotateCommand ? { rotateCommand: deps.rotateCommand } : {}),
      notes: notesOf(
        defs,
        rec.keysAtStart !== null ||
          (!couldHoldHubKeys(rec.target) && deps.keysFingerprint() !== null),
        rec.keysAtStart !== null,
      ),
    };
  }

  function settle(rec: RemovalRecord): void {
    const retry = rec.steps.some((s) => s.status === 'retry');
    if (retry) {
      rec.status = 'retry';
      return;
    }
    if (rec.keysAtStart !== null && deps.keysFingerprint() === rec.keysAtStart) {
      rec.status = 'awaiting-rotation';
      return;
    }
    rec.status = 'done';
    rec.finishedAt ??= iso();
  }

  /** Run every step that is not done, item by item, saving after each item. */
  async function runSteps(
    rec: RemovalRecord,
    opts: RemovalRunOptions,
    from = 0,
    until = Number.POSITIVE_INFINITY,
  ): Promise<void> {
    const defs = steps();
    for (let i = from; i < rec.steps.length && i < until; i++) {
      // The first step (cutting access) gates every other: nothing more runs
      // until it is done, on any path (the start, a retry, the sweep).
      const gate = rec.steps[0];
      if (i > 0 && gate && gate.status !== 'done' && gate.status !== 'skipped') return;
      const step = rec.steps[i]!;
      const def = defs.find((d) => d.name === step.name);
      if (!def || step.status === 'notice' || step.status === 'done' || step.status === 'skipped')
        continue;
      if (step.items.length === 0 && step.note?.startsWith('could not list')) {
        const again = await planStep(def, rec.target);
        step.items = again.items;
        step.status = again.status;
        if (again.note) step.note = again.note;
        else delete step.note;
        if (step.status === 'retry') {
          await save(rec);
          continue;
        }
      }
      for (const item of step.items) {
        if (item.status === 'done' || item.status === 'skipped') continue;
        await assertCurrent(rec);
        if (!def.run) {
          item.status = 'done';
          continue;
        }
        try {
          const out = await def.run(
            rec.target,
            { id: item.id, label: item.label, previous: item.status },
            opts,
          );
          if (out && typeof out === 'object' && 'retry' in out) {
            item.status = 'retry';
            item.note = out.retry;
          } else if (out && typeof out === 'object' && 'skipped' in out) {
            item.status = 'skipped';
            item.note = out.skipped;
          } else {
            item.status = 'done';
            if (typeof out === 'string' && out) item.note = out;
            else delete item.note;
          }
        } catch (err) {
          // Only a refusal ends the removal (the last owner), whoever ran it.
          // A transient error (a busy database) is a retry like any other.
          if (i === 0 && isRemovalRefusal(err)) throw new AccessRefused(err);
          item.status = 'retry';
          item.note = errText(err);
        }
        await save(rec);
      }
      step.status = step.items.some((x) => x.status === 'retry') ? 'retry' : 'done';
      if (step.status === 'done' && step.note?.startsWith('could not list')) delete step.note;
      await save(rec);
    }
  }

  /**
   * `rec` is still the person's job on disk: not closed by a re-invite, and not
   * replaced by a newer removal (one file per person). Otherwise a run in
   * flight stops before it touches anything more, and never writes over it.
   */
  async function assertCurrent(rec: RemovalRecord): Promise<void> {
    const now = await deps.store.read(rec.target.userId);
    if (now && (now.superseded || now.startedAt !== rec.startedAt)) throw new Superseded();
  }

  async function save(rec: RemovalRecord): Promise<void> {
    await assertCurrent(rec);
    rec.updatedAt = iso();
    await deps.store.write(rec);
    deps.notify?.();
  }

  function track(userId: string, work: Promise<void>): Promise<void> {
    const done = work
      .catch((err: unknown) =>
        log(
          err instanceof Superseded
            ? `${userId}: stopped, a newer removal or a re-invite took over`
            : `${userId}: ${errText(err)}`,
        ),
      )
      .finally(() => running.delete(userId));
    running.set(userId, done);
    return done;
  }

  async function finishRun(rec: RemovalRecord, opts: RemovalRunOptions, from: number) {
    try {
      await runSteps(rec, opts, from);
    } catch (err) {
      if (!(err instanceof AccessRefused)) throw err;
      // Refused (a run the hub resumed after a crash, say): the person stays,
      // and so does everything of theirs. The job ends with nothing kept.
      await deps.store.remove(rec.target.userId);
      log(`${rec.target.userId}: refused, nothing removed: ${err.message}`);
      return;
    }
    settle(rec);
    await save(rec);
    log(`${rec.target.userId}: ${rec.status}`);
  }

  return {
    /** What removing `t` will do. Nothing runs. */
    async preview(t: RemovalTarget, self: boolean): Promise<Removal> {
      const defs = steps();
      const planned = await Promise.all(defs.map((d) => planStep(d, t)));
      const keys = deps.keysFingerprint() !== null;
      const holder = couldHoldHubKeys(t);
      return {
        memberId: t.memberId,
        userId: t.userId,
        name: t.name,
        email: t.email,
        self,
        status: 'preview',
        steps: planned,
        ...(keys && holder && deps.rotateCommand ? { rotateCommand: deps.rotateCommand } : {}),
        notes: notesOf(defs, keys, holder),
      };
    },

    /**
     * Start removing `t`. The first step (cutting their access) finishes before
     * this returns, and a throw there (the last owner) leaves nothing behind;
     * the rest runs in the background.
     */
    async start(t: RemovalTarget, who: { self: boolean; by?: string | null }): Promise<Removal> {
      // Claimed before the first await, so two requests at once cannot both run.
      if (running.has(t.userId)) {
        throw new RemovalConflictError(`${t.name} is being removed already`);
      }
      const marker = Promise.resolve();
      running.set(t.userId, marker);
      try {
        const existing = await deps.store.read(t.userId);
        if (existing && existing.status !== 'done') {
          // The same membership: that removal is still going. Another one: they
          // were invited back since, and that old job is over.
          if (existing.target.memberId === t.memberId) {
            throw new RemovalConflictError(
              `${t.name} has a removal that has not finished; retry it instead`,
            );
          }
          await closeSuperseded(existing);
        }
        const target = deps.snapshot ? await deps.snapshot(t) : t;
        const defs = steps();
        const planned = await Promise.all(defs.map((d) => planStep(d, target)));
        const rec: RemovalRecord = {
          target,
          self: who.self,
          ...(who.by ? { by: who.by } : {}),
          status: 'running',
          startedAt: iso(),
          updatedAt: iso(),
          keysAtStart: couldHoldHubKeys(target) ? deps.keysFingerprint() : null,
          steps: planned,
        };
        // On disk before anything changes: a crash past the membership's end
        // leaves a job the sweep finishes, never a person half removed.
        rec.updatedAt = iso();
        await deps.store.write(rec);
        // The access step throws only when it refused before changing anything
        // (the last owner): that is the caller's answer, and nothing is kept.
        // A failure after the membership is gone is a `retry` item instead, and
        // a failed save leaves the job on disk for the sweep.
        try {
          await runSteps(rec, { wake: false }, 0, 1);
        } catch (err) {
          if (err instanceof AccessRefused) {
            await deps.store.remove(t.userId).catch(() => undefined);
            throw err.cause;
          }
          throw err;
        }
        running.delete(t.userId);
        void track(t.userId, finishRun(rec, { wake: false }, 1));
        return view(rec);
      } finally {
        if (running.get(t.userId) === marker) running.delete(t.userId);
      }
    },

    /** Run every unfinished step of `userId`'s removal again. */
    async retry(userId: string, opts: Partial<RemovalRunOptions> = {}): Promise<Removal | null> {
      if (running.has(userId)) throw new RemovalConflictError('the removal is running right now');
      const marker = Promise.resolve();
      running.set(userId, marker);
      let rec: RemovalRecord | null;
      try {
        rec = await deps.store.read(userId);
        if (!rec || rec.status === 'done') {
          running.delete(userId);
          return rec ? view(rec) : null;
        }
        rec.status = 'running';
        await save(rec);
      } catch (err) {
        running.delete(userId);
        throw err;
      }
      running.delete(userId);
      void track(userId, finishRun(rec, { wake: opts.wake === true }, 0));
      return view(rec);
    },

    /**
     * `userId` was invited back: an unfinished removal of theirs is over (its
     * boxes and subscriptions are dealt with; what it had left is theirs again).
     */
    async supersede(userId: string): Promise<void> {
      const rec = await deps.store.read(userId);
      if (rec && rec.status !== 'done') await closeSuperseded(rec);
    },

    async get(userId: string): Promise<Removal | null> {
      const rec = await deps.store.read(userId);
      if (!rec) return null;
      if (rec.status === 'awaiting-rotation' && keysRotated(rec)) {
        settle(rec);
        await save(rec);
      }
      return view(rec);
    },

    /** Removals of `organizationId` that have not finished, newest first. */
    async unfinished(organizationId: string): Promise<Removal[]> {
      return (await deps.store.list())
        .filter((r) => r.status !== 'done' && r.target.organizationId === organizationId)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .map(view);
    },

    /** The organization a removal of `userId` took them out of. */
    async organizationOf(userId: string): Promise<string | null> {
      return (await deps.store.read(userId))?.target.organizationId ?? null;
    },

    /** The removal of the membership `memberId`, if one was started. */
    async byMember(memberId: string): Promise<RemovalRecord | null> {
      return (await deps.store.list()).find((r) => r.target.memberId === memberId) ?? null;
    },

    /** The remover says the keys were rotated; refused while this hub runs with the old ones. */
    async confirmRotation(userId: string): Promise<Removal | null> {
      const rec = await deps.store.read(userId);
      if (!rec) return null;
      if (rec.status !== 'awaiting-rotation') return view(rec);
      if (!keysRotated(rec)) {
        throw new RemovalConflictError(
          `this hub still runs with the keys it had when the removal started; run \`${deps.rotateCommand ?? 'agentbox hub update --rotate-keys'}\` first`,
        );
      }
      settle(rec);
      await save(rec);
      return view(rec);
    },

    /**
     * Retry every removal that has something left (`retry`, or `running` when
     * the hub stopped mid-way), and finish those whose keys have been rotated
     * since. Run at boot and on a timer.
     */
    async sweep(): Promise<void> {
      for (const rec of await deps.store.list()) {
        const userId = rec.target.userId;
        if (running.has(userId) || rec.superseded) continue;
        if (rec.status === 'retry' || rec.status === 'running') {
          await this.retry(userId).catch((err: unknown) => log(`${userId}: ${errText(err)}`));
        } else if (rec.status === 'awaiting-rotation' && keysRotated(rec)) {
          settle(rec);
          await save(rec);
        }
      }
    },

    /** Tests: wait for a removal's background run. */
    async settled(userId: string): Promise<void> {
      await running.get(userId);
    },
  };

  async function closeSuperseded(rec: RemovalRecord): Promise<void> {
    rec.status = 'done';
    rec.superseded = true;
    rec.finishedAt = iso();
    await save(rec);
    log(`${rec.target.userId}: closed, the person was invited back`);
  }

  function keysRotated(rec: RemovalRecord): boolean {
    return rec.keysAtStart === null || deps.keysFingerprint() !== rec.keysAtStart;
  }
}

export type RemovalBackend = ReturnType<typeof createRemovalBackend>;

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One JSON file per person under `dir` (`STATE_DIR/hub/removals`). */
export function fileRemovalStore(dir: string): RemovalStore {
  const pathOf = (userId: string): string =>
    join(dir, `${Buffer.from(userId).toString('base64url')}.json`);
  const parse = (raw: string): RemovalRecord | null => {
    try {
      const v = JSON.parse(raw) as RemovalRecord;
      return v && typeof v === 'object' && v.target && Array.isArray(v.steps) ? v : null;
    } catch {
      return null;
    }
  };
  return {
    async read(userId) {
      try {
        return parse(await readFile(pathOf(userId), 'utf8'));
      } catch {
        return null;
      }
    },
    async list() {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        return [];
      }
      const out: RemovalRecord[] = [];
      for (const n of names) {
        if (!n.endsWith('.json')) continue;
        const rec = await readFile(join(dir, n), 'utf8').then(parse, () => null);
        if (rec) out.push(rec);
      }
      return out;
    },
    async write(rec) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const path = pathOf(rec.target.userId);
      const tmp = `${path}.tmp.${randomUUID()}`;
      await writeFile(tmp, `${JSON.stringify(rec, null, 2)}\n`, { mode: 0o600 });
      await rename(tmp, path);
    },
    async remove(userId) {
      await rm(pathOf(userId), { force: true });
    },
  };
}
