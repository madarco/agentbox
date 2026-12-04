// Where a person's box instructions live, and whose a box gets.
//
// On the machine that builds boxes (a local hub or a control box), next to the
// person's git identity: `~/.agentbox/hub/users/<id>/box-instructions.md` on a
// hub with users, `~/.agentbox/hub/box-instructions.md` on a hub without users
// (its one person). The PC can be off: a control box reads its own disk.
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { STATE_DIR, withFileLock } from '@agentbox/config';
import {
  applyBoxInstructions,
  boxHoldsInstructions,
  checkBoxInstructions,
  providerWarning,
  type BoxInstructionsExecResult,
} from '@agentbox/core';

const USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const FILE = 'box-instructions.md';

function hubDir(dir?: string): string {
  return dir ?? join(STATE_DIR, 'hub');
}

/** The file for `userId`, or the hub-wide one for `null`. Throws on a malformed id. */
export function boxInstructionsPath(userId: string | null, dir?: string): string {
  if (userId === null) return join(hubDir(dir), FILE);
  if (!USER_ID_RE.test(userId)) throw new Error('bad user id');
  return join(hubDir(dir), 'users', userId, FILE);
}

/** The stored text, or null when there is none (or it no longer passes the check). */
export async function readBoxInstructions(
  userId: string | null,
  dir?: string,
): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(boxInstructionsPath(userId, dir), 'utf8');
  } catch {
    return null;
  }
  const checked = checkBoxInstructions(raw);
  return checked.ok ? checked.value : null;
}

/** Store (or, with null, delete) the text. Throws when it does not pass the check. */
export async function writeBoxInstructions(
  userId: string | null,
  text: string | null,
  dir?: string,
): Promise<string | null> {
  const checked = checkBoxInstructions(text);
  if (!checked.ok) throw new Error(checked.error);
  const path = boxInstructionsPath(userId, dir);
  // Before the lock, which creates the folder with the default mode itself.
  if (checked.value !== null) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (userId !== null) await chmod(dirname(path), 0o700);
  }
  await withFileLock(path, async () => {
    if (checked.value === null) {
      await rm(path, { force: true });
      return;
    }
    const tmp = `${path}.${String(process.pid)}.tmp`;
    try {
      await writeFile(tmp, `${checked.value}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  });
  return checked.value;
}

/**
 * The text a box gets: its owner's, and only theirs. A box with no owner gets
 * the hub-wide text, which exists only on a hub without users: a hub that has
 * them hands it to its first owner at boot ({@link adoptHubWideBoxInstructions}).
 * A caller that knows the hub has users (`hasUsers`) skips it anyway.
 */
export async function boxInstructionsForOwner(
  owner: { ownerUserId?: string | null; hasUsers?: boolean },
  dir?: string,
): Promise<string | null> {
  const id = owner.ownerUserId?.trim();
  if (id) {
    if (!USER_ID_RE.test(id)) return null;
    return readBoxInstructions(id, dir);
  }
  if (owner.hasUsers) return null;
  return readBoxInstructions(null, dir);
}

/**
 * The create-time step: write the box owner's text (or none, which strips a
 * block a checkpoint carried in) through the provider's own exec.
 *
 * Fails closed: when the write fails and the box still holds instructions
 * (a block a checkpoint or snapshot carried in from somebody's box), or that
 * cannot be checked, it throws and the create fails. When the box holds none,
 * the owner's own text is the only loss: a warning the person sees, and the
 * create goes on.
 */
export async function applyOwnerBoxInstructions(opts: {
  exec: (argv: string[]) => Promise<BoxInstructionsExecResult>;
  ownerUserId?: string | null;
  hasUsers?: boolean;
  log: (line: string) => void;
  dir?: string;
}): Promise<void> {
  let text: string | null = null;
  try {
    text = await boxInstructionsForOwner(
      {
        ...(opts.ownerUserId ? { ownerUserId: opts.ownerUserId } : {}),
        ...(opts.hasUsers ? { hasUsers: true } : {}),
      },
      opts.dir,
    );
    const done = await applyBoxInstructions(opts.exec, text);
    if (text) opts.log(`box instructions: applied the owner's (${done})`);
    return;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    const holds = await boxHoldsInstructions(opts.exec);
    if (holds !== false) {
      throw new Error(
        holds
          ? `box instructions: this box holds instructions it could not replace (from the checkpoint or snapshot it was made from), so it is not created: ${why}`
          : `box instructions: could not write them, nor check that the box holds nobody else's, so it is not created: ${why}`,
      );
    }
    if (text) {
      opts.log(
        providerWarning(
          `This box was created without your own box instructions (${why}). Retry with \`agentbox instructions apply <box>\`.`,
        ),
      );
    } else {
      opts.log(`box instructions: none to write, and none in the box (${why})`);
    }
  }
}

/**
 * On a hub that has users: the hub-wide text from before it had them becomes
 * the first owner's (kept when they already have their own), and the hub-wide
 * file goes. Run at every boot; a no-op once it is gone. After it, no create
 * can hand an ownerless box anybody's text, so create, apply and a reassign
 * agree that such a box gets none.
 */
export async function adoptHubWideBoxInstructions(
  firstOwner: string,
  dir?: string,
): Promise<'adopted' | 'dropped' | null> {
  const hubWide = await readBoxInstructions(null, dir);
  const path = boxInstructionsPath(null, dir);
  if (hubWide === null) {
    await rm(path, { force: true });
    return null;
  }
  const own = await readBoxInstructions(firstOwner, dir);
  if (own === null) await writeBoxInstructions(firstOwner, hubWide, dir);
  await rm(path, { force: true });
  return own === null ? 'adopted' : 'dropped';
}
