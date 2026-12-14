// How the web shows who a box belongs to and what the viewer may do with it.
// Pure, so the pages and their tests share it. The rules themselves are the
// hub's (`Box.access`, from lib/authz.ts): this only reads them, and falls back
// to the role check the page did before owners when a hub sends no `access`.
import type { Box, UserRef } from '../../../lib/boxes/types';

/** The box lists' scope: the viewer's own boxes, or everyone's in the organization. */
export type BoxScope = 'mine' | 'team';

export const BOX_SCOPE_KEY = 'hub-box-scope';

/** The hub names owners (it has users and is new enough): the scope and owner UI apply. */
export function hubNamesOwners(boxes: readonly Pick<Box, 'owner' | 'access'>[]): boolean {
  return boxes.some((b) => b.owner !== undefined || b.access !== undefined);
}

/** Whether `box` is in `scope` for viewer `meId`. A box with no owner is nobody's: Team only. */
export function inScope(
  box: Pick<Box, 'owner'>,
  scope: BoxScope,
  meId: string | undefined,
): boolean {
  return scope === 'team' || (meId !== undefined && box.owner?.id === meId);
}

/** "Ada" or "you". */
export function personLabel(user: UserRef, meId: string | undefined): string {
  return user.id === meId ? 'you' : firstName(user.name);
}

export function firstName(name: string): string {
  const n = name.trim();
  return n.split(/\s+/)[0] || n;
}

/** A control's state: hidden, shown, or shown disabled with the reason. */
export interface ControlState {
  show: boolean;
  disabledReason?: string;
}

export interface BoxControls {
  /** Start, stop, pause, resume, rename. */
  manage: ControlState;
  push: ControlState;
  destroy: ControlState;
  /** Open a terminal or an editor on the box. */
  attach: ControlState;
  /** Reassign the box. */
  assign: ControlState;
}

const NOT_YOURS = 'Not available to you on this box';

function fromFlag(flag: boolean | undefined, roleDenied: string | undefined): ControlState {
  // The page's own refusal (a role below the gate's, a second factor owed) wins.
  if (roleDenied) return { show: false };
  if (flag === undefined) return { show: true };
  return flag ? { show: true } : { show: true, disabledReason: NOT_YOURS };
}

/**
 * Every box control from `box.access`. `roleDenied` is the page's own check
 * (`useDenied('manageBoxes')`): it hides what the gate would refuse anyway (a
 * second factor owed), and is all a hub without `access` (an older one, or one
 * without users) leaves to go by, exactly as the page behaved before.
 */
export function boxControls(
  box: Pick<Box, 'access' | 'owner' | 'assignIncomplete'>,
  roleDenied: string | undefined,
  meId?: string,
): BoxControls {
  const a = box.access;
  // Not attachable to someone else's box; to the viewer's own or a box with no
  // owner only while a reassign is moving it.
  const attach: ControlState =
    a && !a.attach
      ? {
          show: true,
          disabledReason: box.assignIncomplete
            ? `The reassign to ${firstName(box.assignIncomplete.to.name)} did not finish: reassign it again to open a terminal`
            : box.owner && box.owner.id !== meId
              ? `Assigned to ${firstName(box.owner.name)}: reassign it to yourself to open a terminal`
              : 'A reassign is moving this box: try again in a moment',
        }
      : { show: true };
  return {
    manage: fromFlag(a?.manage, roleDenied),
    push: fromFlag(a?.push, roleDenied),
    destroy: fromFlag(a?.destroy, roleDenied),
    attach,
    assign: { show: !roleDenied && a?.reassign === true },
  };
}

/**
 * Why a section's controls of `kind` are off for this viewer, or undefined
 * when they work: the page's role refusal, else what `box.access` says.
 */
export function controlDenied(
  box: Pick<Box, 'access' | 'owner'>,
  kind: keyof BoxControls,
  roleDenied: string | undefined,
  meId?: string,
): string | undefined {
  if (roleDenied) return roleDenied;
  const c = boxControls(box, undefined, meId)[kind];
  return c.show ? c.disabledReason : NOT_YOURS;
}

/**
 * Approvals in the order the page shows them: the viewer's own, then
 * teammates', then boxes nobody owns. A hub that says nothing of owners keeps
 * one list (`split` false, everything in `mine`).
 */
export function approvalGroups<T extends { mine?: boolean; owner?: unknown }>(
  approvals: readonly T[],
): { mine: T[]; teammates: T[]; unowned: T[]; split: boolean } {
  const split = approvals.some((a) => a.mine !== undefined);
  if (!split) return { mine: [...approvals], teammates: [], unowned: [], split };
  return {
    mine: approvals.filter((a) => a.mine === true),
    teammates: approvals.filter((a) => a.mine === false),
    unowned: approvals.filter((a) => a.mine === undefined),
    split,
  };
}
