// What a reassign does to a box row, for every place that lists boxes (GET
// /boxes and the web dashboard): nobody attaches while one runs, and a reassign
// that did not finish shows on the row (`assignIncomplete`) and keeps attach off
// for every person, as the attach gate (`assertMayAttach`) refuses it.
import { can, type AuthzCaller } from '../../../lib/authz';
import type { BoxAccess, UserRef } from '../../../lib/boxes/types';
import type { HubBackend } from '../../../lib/boxes/backend-types';
import { userNames } from '../../(iam)/lib/people';

export interface AssignIncompleteRow {
  to: UserRef;
  step?: string;
  error: string;
}

type Row = { id: string; access?: BoxAccess };

export async function withReassignState<T extends Row>(
  rows: readonly T[],
  caller: Pick<AuthzCaller, 'actor' | 'role' | 'userId' | 'organizationId'>,
  backend: Pick<HubBackend, 'boxReassigning' | 'assignIncompleteAll'> | null | undefined,
): Promise<Array<T & { assignIncomplete?: AssignIncompleteRow }>> {
  if (!backend || rows.length === 0) return [...rows];
  // One read for the whole listing; a listing never fails over it.
  const all = await Promise.resolve()
    .then(() => backend.assignIncompleteAll())
    .catch(() => new Map<string, never>());
  const ids = new Set(rows.map((r) => r.id));
  const half = [...all].filter(([id]) => ids.has(id));
  const names =
    half.length > 0
      ? await userNames(half.map(([, h]) => h.to)).catch(() => new Map<string, string>())
      : new Map<string, string>();
  const incomplete = new Map<string, AssignIncompleteRow>(
    half.map(([id, h]) => [
      id,
      {
        to: { id: h.to, name: names.get(h.to) ?? h.to },
        ...(h.step ? { step: h.step } : {}),
        error: h.error,
      },
    ]),
  );
  const personRefused = !can(caller, 'box.attach', { assignIncomplete: true });
  return rows.map((r) => {
    const h = incomplete.get(r.id);
    const row = h ? { ...r, assignIncomplete: h } : r;
    if (!row.access) return row;
    const refused = backend.boxReassigning(r.id) || (h !== undefined && personRefused);
    return refused ? { ...row, access: { ...row.access, attach: false } } : row;
  });
}
