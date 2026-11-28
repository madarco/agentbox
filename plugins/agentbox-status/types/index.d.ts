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
};

/** Which boxes the band counts; `auto` is session when it has boxes, else project. */
export type Scope = 'auto' | 'session' | 'project' | 'all';

declare module 'claude-code' {
  interface PluginState {
    'agentbox-status': {
      /** The last poll's boxes, for the menu; null while the hub is unreachable. */
      snapshot: Shaped<Snapshot | null>;
      /** Pending approvals on those boxes. */
      approvals: number;
      scope: Scope;
      /** Approval ids already announced, so each toasts once. */
      seenApprovals: readonly string[];
    };
  }
}
