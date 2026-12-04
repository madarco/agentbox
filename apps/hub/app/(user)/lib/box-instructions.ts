// A person's own box instructions on the hub: whose text a request edits, and
// the reassign step that swaps a box onto its new owner's.
//
// The text lives next to the person's git identity (`users/<id>/`, see
// @agentbox/sandbox-core `box-instructions-store.ts`). Who a request edits for
// follows the custody slots: the signed-in person or a device's owner; the API
// key, the hub token and an ownerless device act for the first owner; a hub
// without users has one text.
import {
  applyBoxInstructions,
  BOX_INSTRUCTIONS_MAX_BYTES,
  checkBoxInstructions,
  type BoxInstructionsExecResult,
} from '@agentbox/core';
import type { BoxInstructionsView } from '@agentbox/hub-api';
import {
  boxInstructionsForOwner,
  readBoxInstructions,
  writeBoxInstructions,
} from '@agentbox/sandbox-core';
import type { AssignStep } from '../../(boxes)/lib/assign';
import { firstOwnerId, hasUsers } from '../../(iam)/lib/people';

export interface BoxInstructionsDeps {
  hasUsers?: () => boolean;
  firstOwner?: () => Promise<string | null>;
  /** The hub state folder (`~/.agentbox/hub`); a test points it at a temp dir. */
  dir?: string;
}

export class BoxInstructionsError extends Error {
  override name = 'BoxInstructionsError';
  constructor(
    readonly code: 'invalid_request' | 'not_found',
    message: string,
  ) {
    super(message);
  }
}

/**
 * The person a request edits the text of: a user id, or null for a hub
 * without users (its one text). Throws `not_found` on a hub with users that
 * nobody owns yet.
 */
export async function boxInstructionsSubject(
  scope: { userId: string | null },
  deps: BoxInstructionsDeps = {},
): Promise<string | null> {
  if (!(deps.hasUsers ?? hasUsers)()) return null;
  if (scope.userId) return scope.userId;
  const owner = await (deps.firstOwner ?? (() => firstOwnerId()))();
  if (!owner) throw new BoxInstructionsError('not_found', 'Nobody owns this hub yet.');
  return owner;
}

function view(subject: string | null, text: string | null): BoxInstructionsView {
  return { text, scope: subject === null ? 'hub' : 'user', maxBytes: BOX_INSTRUCTIONS_MAX_BYTES };
}

export async function describeBoxInstructions(
  scope: { userId: string | null },
  deps: BoxInstructionsDeps = {},
): Promise<BoxInstructionsView> {
  const subject = await boxInstructionsSubject(scope, deps);
  return view(subject, await readBoxInstructions(subject, deps.dir));
}

export async function setBoxInstructions(
  scope: { userId: string | null },
  raw: unknown,
  deps: BoxInstructionsDeps = {},
): Promise<BoxInstructionsView> {
  const checked = checkBoxInstructions(raw);
  if (!checked.ok) throw new BoxInstructionsError('invalid_request', checked.error);
  const subject = await boxInstructionsSubject(scope, deps);
  return view(subject, await writeBoxInstructions(subject, checked.value, deps.dir));
}

/** The text a box gets on this hub: its owner's, never anyone else's. */
export function boxInstructionsOfOwner(
  ownerUserId: string | null | undefined,
  deps: BoxInstructionsDeps = {},
): Promise<string | null> {
  return boxInstructionsForOwner(
    {
      ...(ownerUserId ? { ownerUserId } : {}),
      hasUsers: (deps.hasUsers ?? hasUsers)(),
    },
    deps.dir,
  );
}

/**
 * Write the owner's text into a box through `exec` (the provider's, as
 * `vscode`). Null from `exec` means the box is not running.
 */
export async function writeOwnerInstructionsIntoBox(
  ownerUserId: string | null | undefined,
  exec: (argv: string[]) => Promise<BoxInstructionsExecResult | null>,
  deps: BoxInstructionsDeps = {},
): Promise<{ status: 'applied'; text: string | null; detail: string } | { status: 'not-running' }> {
  const text = await boxInstructionsOfOwner(ownerUserId, deps);
  let stopped = false;
  try {
    const detail = await applyBoxInstructions(async (argv) => {
      const r = await exec(argv);
      if (r === null) {
        stopped = true;
        return { exitCode: 1, stdout: '', stderr: 'the box is not running' };
      }
      return r;
    }, text);
    return { status: 'applied', text, detail };
  } catch (err) {
    if (stopped) return { status: 'not-running' };
    throw err;
  }
}

/**
 * The reassign step: the box drops the previous owner's text and takes the new
 * owner's (or none). A box that is not running stops the reassign, as the git
 * identity step does: it would otherwise keep the previous owner's text.
 */
export function boxInstructionsAssignStep(deps: BoxInstructionsDeps = {}): AssignStep {
  return {
    name: 'box-instructions',
    async run(ctx, assign) {
      if (!(deps.hasUsers ?? hasUsers)()) {
        return 'this hub has no users: the instructions are left as they are';
      }
      if (!ctx.record) {
        return 'this hub has no record of the box, so its instructions were left as they are';
      }
      if (!assign.execInBox) throw new Error('this hub cannot run commands in the box');
      const record = ctx.record;
      const r = await writeOwnerInstructionsIntoBox(
        ctx.to,
        (argv) => assign.execInBox!(record, argv),
        deps,
      );
      if (r.status === 'not-running') {
        throw new Error(
          "the box is not running, so it still has the previous owner's instructions: start it and reassign again",
        );
      }
      return r.text ? "the new owner's instructions" : 'the new owner has none: removed any';
    },
  };
}
