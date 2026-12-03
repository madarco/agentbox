// The skills step of a box reassign: once the box has its new owner, it pulls
// that person's set (the team skills plus the new owner's own) and drops the old
// owner's. The relay resolves the set from the box's registration, so the step
// only has to make the box ask again; `agentbox-ctl skills sync` removes what it
// installed and the new set no longer holds.
//
// The assign job (phase 4 of the multi-user plan) runs it after the owner has
// changed, and keeps attach refused until it has finished.
import type { SkillSyncOutcome } from './skill-boxes';

export interface ReassignSkillsDeps {
  syncSkillBoxes(opts: { boxIds: string[] }): Promise<SkillSyncOutcome[]>;
}

export interface ReassignSkillsResult {
  /** `done`: the box holds the new owner's set now, or (stopped) gets it at its next start. */
  status: 'done' | 'failed';
  detail?: string;
}

export async function reassignBoxSkills(
  deps: ReassignSkillsDeps,
  boxId: string,
): Promise<ReassignSkillsResult> {
  const [outcome] = await deps.syncSkillBoxes({ boxIds: [boxId] });
  if (!outcome) return { status: 'failed', detail: 'the box was not synced' };
  if (outcome.status === 'failed') {
    return { status: 'failed', ...(outcome.detail ? { detail: outcome.detail } : {}) };
  }
  // A stopped box pulls its owner's set from the registration when it starts.
  return { status: 'done', ...(outcome.detail ? { detail: outcome.detail } : {}) };
}
