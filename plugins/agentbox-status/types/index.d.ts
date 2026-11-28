export type BoxStatus =
  | 'approval'
  | 'working'
  | 'waiting'
  | 'idle'
  | 'done'
  | 'error'
  | 'paused'
  | 'stopped'
  | 'creating';

export type BoxSummary = { id: string; name: string; status: BoxStatus };

export type Snapshot = {
  /** Boxes this Claude session launched (its hub manager record). */
  session: readonly BoxSummary[];
  /** The project's other boxes. */
  project: readonly BoxSummary[];
  /** Every other box on the hub. */
  other: readonly BoxSummary[];
  /** Pending approvals for boxes in either list. */
  approvals: number;
};

/** Which boxes the band counts; `auto` is session when it has boxes, else project. */
export type Scope = 'auto' | 'session' | 'project' | 'all';

export type EventKind = 'push' | 'pr' | 'merged' | 'closed' | 'ready' | 'failed' | 'box';

/** One workspace timeline item, as the ticker shows it. */
export type EventLine = {
  id: string;
  kind: EventKind;
  /** What happened, drawn bold in the kind's color: `PR #8 merged`, `Pushed +12 -3`. */
  title: string;
  /** Who: the box, or the branch when no box is known. */
  detail?: string;
  /** `title · detail`, for the terminal and an alt text. */
  text: string;
  at: string;
};

export type Ticker = {
  /** The newest line's id: a new key is a new roll. */
  key: string;
  /** Oldest to newest. */
  lines: readonly EventLine[];
  /** False for what was already there when the session started. */
  animate: boolean;
};

declare module 'claude-code' {
  interface PluginState {
    'agentbox-status': {
      snapshot: Snapshot | null;
      seenApprovals: readonly string[];
      ticker: Ticker | null;
      seenEvents: readonly string[];
      /** Minutes since the epoch at the last poll: redraws the ticker's age. */
      minute: number;
      scope: Scope;
    };
  }
}
