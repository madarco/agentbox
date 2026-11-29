export type BoxStatus =
  | 'approval'
  | 'working'
  | 'waiting'
  | 'idle'
  /** Running, with no agent state reported. */
  | 'running'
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
};

/** Which boxes the band counts; `auto` is session when it has boxes, else project. */
export type Scope = 'auto' | 'session' | 'project' | 'all';

export type EventKind = 'push' | 'pr' | 'merged' | 'closed' | 'ready' | 'failed' | 'box';

/** One workspace timeline item, as the ticker shows it. */
export type EventLine = {
  id: string;
  kind: EventKind;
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
      /** The last poll's boxes, for the menu; null while the hub is unreachable. */
      snapshot: Shaped<Snapshot | null>;
      /** Pending approvals on those boxes. */
      approvals: number;
      scope: Scope;
      ticker: Ticker | null;
      /** Timeline ids already shown, so only new ones roll in. */
      seenEvents: readonly string[];
      /** Minutes since the epoch at the last poll: redraws the ticker's age. */
      minute: number;
      /** Approval ids already announced, so each toasts once. */
      seenApprovals: readonly string[];
    };
  }
}
