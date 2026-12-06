/**
 * The two macOS slots (plan §6.1). VZ and Apple's licence allow two running macOS guests per Mac;
 * the hub counts its own (boxes and in-flight bakes) before a start and refuses a third with the
 * names of the two that hold the slots. Other apps' VMs (UTM, tart, Parallels) are invisible here,
 * so the helper's `vm_limit_exceeded` at start is the backstop, mapped to the same kind of message.
 *
 * The count and the start that takes the slot run under one lock file, so two creates (the hub
 * worker may run them in separate processes) cannot both see one free slot.
 */
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { UserFacingError } from '@agentbox/core';
import { HelperError, isProcessAlive, type HelperProbe } from './helper-client.js';
import { MACOS_SLOT_LIMIT } from './macos.js';
import { vzBakesDir, vzBoxesDir, vzHome } from './paths.js';

/** Sandbox ids of vz-macos boxes; the Linux backend owns `vz-`. */
export const VZ_MACOS_ID_PREFIX = 'vzm-';

export interface MacosSlotHolder {
  kind: 'box' | 'bake';
  /** The box's sandbox id, or the bake dir's name. */
  id: string;
  /** The box name, when the box dir records one. */
  name?: string;
  dir: string;
}

/** The running macOS VMs this hub owns. A helper that does not answer still holds its slot. */
export async function macosSlotHolders(
  home: string,
  probe: (boxDir: string) => Promise<HelperProbe>,
): Promise<MacosSlotHolder[]> {
  const out: MacosSlotHolder[] = [];
  const boxes = vzBoxesDir(home);
  for (const id of await readdir(boxes).catch(() => [] as string[])) {
    if (!id.startsWith(VZ_MACOS_ID_PREFIX)) continue;
    const dir = join(boxes, id);
    if ((await probe(dir)).status === 'exited') continue;
    const name = await readFile(join(dir, 'box.json'), 'utf8')
      .then((t) => (JSON.parse(t) as { name?: unknown }).name)
      .catch(() => undefined);
    out.push({ kind: 'box', id, dir, ...(typeof name === 'string' ? { name } : {}) });
  }
  const bakes = vzBakesDir(home);
  for (const id of await readdir(bakes).catch(() => [] as string[])) {
    const dir = join(bakes, id);
    const kind = await readFile(join(dir, 'vm.json'), 'utf8')
      .then((t) => (JSON.parse(t) as { kind?: unknown }).kind)
      .catch(() => undefined);
    if (kind !== 'macos') continue;
    if ((await probe(dir)).status === 'exited') continue;
    out.push({ kind: 'bake', id, dir });
  }
  return out;
}

function describeHolder(h: MacosSlotHolder): string {
  if (h.kind === 'bake') return 'a vz-macos bake';
  return h.name ? `box ${h.name} (${h.id})` : `box ${h.id}`;
}

/** "2 of 2 macOS slots in use (box a, box b)" plus what to do about it. */
export function slotsFullMessage(holders: readonly MacosSlotHolder[]): string {
  return (
    `vz-macos: ${String(holders.length)} of ${String(MACOS_SLOT_LIMIT)} macOS slots in use ` +
    `(${holders.map(describeHolder).join(', ')}). macOS allows ${String(MACOS_SLOT_LIMIT)} macOS ` +
    'virtual machines running at once on a Mac. Stop one of them (`agentbox stop <box>`) and try again.'
  );
}

/** The helper's VZ code 6: the limit was hit by VMs this hub does not know about. */
export function vmLimitMessage(err: HelperError, holders: readonly MacosSlotHolder[]): string {
  const ours =
    holders.length > 0
      ? ` AgentBox runs ${holders.map(describeHolder).join(', ')}; the other slot is held by another app.`
      : ' No AgentBox macOS box runs, so another app holds the slots.';
  return (
    `vz-macos: this Mac already runs ${String(MACOS_SLOT_LIMIT)} macOS virtual machines, the most macOS allows.` +
    `${ours} Quit a macOS VM in UTM, tart or Parallels, or stop a box, and try again. (${err.message})`
  );
}

export interface SlotLockOptions {
  /** Give up waiting for another start after this long. Default 5 min. */
  waitMs?: number;
  /** A lock older than this whose owner is gone is taken over. Default 10 min. */
  staleMs?: number;
}

/** `~/.agentbox/vz/macos-slots.lock/`: a dir (mkdir is atomic) holding the owner's pid. */
export function macosSlotLockDir(home: string): string {
  return join(vzHome(home), 'macos-slots.lock');
}

async function acquire(home: string, opts: SlotLockOptions): Promise<() => Promise<void>> {
  const dir = macosSlotLockDir(home);
  const deadline = Date.now() + (opts.waitMs ?? 5 * 60_000);
  await mkdir(vzHome(home), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      await mkdir(dir, { mode: 0o700 });
      await writeFile(join(dir, 'pid'), `${String(process.pid)}\n`);
      return () => rm(dir, { recursive: true, force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const pid = Number.parseInt(await readFile(join(dir, 'pid'), 'utf8').catch(() => ''), 10);
    const age = await stat(dir)
      .then((s) => Date.now() - s.mtimeMs)
      .catch(() => 0);
    const ownerGone = Number.isInteger(pid) ? !isProcessAlive(pid) : age > 5_000;
    if (ownerGone || age > (opts.staleMs ?? 10 * 60_000)) {
      await rm(dir, { recursive: true, force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new UserFacingError(
        `vz-macos: another macOS box start (pid ${String(pid)}) has held ${dir} for ${String(Math.round(age / 1000))} s; try again`,
      );
    }
    await delay(250);
  }
}

/**
 * Run `start` (which must leave the VM running, or fail) holding the slot lock, after checking a
 * slot is free. `self` is the box or bake dir being started: its own helper never counts against it.
 */
export async function withMacosSlot<T>(
  home: string,
  probe: (boxDir: string) => Promise<HelperProbe>,
  self: string,
  start: () => Promise<T>,
  opts: SlotLockOptions = {},
): Promise<T> {
  const release = await acquire(home, opts);
  try {
    const holders = (await macosSlotHolders(home, probe)).filter((h) => h.dir !== self);
    if (holders.length >= MACOS_SLOT_LIMIT) throw new UserFacingError(slotsFullMessage(holders));
    try {
      return await start();
    } catch (err) {
      if (err instanceof HelperError && err.code === 'vm_limit_exceeded') {
        throw new UserFacingError(vmLimitMessage(err, holders));
      }
      throw err;
    }
  } finally {
    await release();
  }
}
