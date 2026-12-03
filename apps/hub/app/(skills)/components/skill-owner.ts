// Whose a library skill is, as the skills page shows it, and the team-library
// moves the viewer has: the owner asks (or withdraws the request), an admin
// moves it into the team library (or declines the request). The API decides;
// this only offers what it documents. Pure, for the page and its tests.
import type { SkillSummary } from '@agentbox/hub-api';

export interface TeamMove {
  label: string;
  title: string;
  withdraw: boolean;
}

export interface SkillOwnership {
  /** `yours`, `Ada's` or `team`; empty on a hub without users. */
  label: string;
  title: string;
  mine: boolean;
  moves: TeamMove[];
}

export function skillOwnership(
  s: Pick<SkillSummary, 'owner' | 'teamRequest'>,
  meId: string | undefined,
  admin: boolean,
): SkillOwnership | null {
  if (!meId) return null;
  if (!s.owner) {
    return {
      label: 'team',
      title: 'A team skill: every box gets it',
      mine: false,
      moves: [],
    };
  }
  const mine = s.owner.id === meId;
  const first = s.owner.name.trim().split(/\s+/)[0] || s.owner.name;
  const moves: TeamMove[] = [];
  if (admin) {
    moves.push({
      label: 'Move to team',
      title: 'Every box gets it, not only its owner’s',
      withdraw: false,
    });
    if (s.teamRequest) {
      moves.push({
        label: mine ? 'Withdraw request' : 'Decline',
        title: 'Keep it the owner’s own skill',
        withdraw: true,
      });
    }
  } else if (mine) {
    moves.push(
      s.teamRequest
        ? { label: 'Withdraw request', title: 'Keep it your own skill', withdraw: true }
        : {
            label: 'Ask for team',
            title: 'Ask an admin to move it into the team library, so every box gets it',
            withdraw: false,
          },
    );
  }
  return {
    label: mine ? 'yours' : `${first}'s`,
    title: mine
      ? 'Your own skill: only the boxes you own get it'
      : `${s.owner.name}'s own skill: only the boxes they own get it`,
    mine,
    moves,
  };
}
