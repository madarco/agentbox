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
  /** Pending approvals for boxes in either list. */
  approvals: number;
};

declare module 'claude-code' {
  interface PluginState {
    agentbox: {
      snapshot: Snapshot | null;
      seenApprovals: readonly string[];
    };
  }
}
