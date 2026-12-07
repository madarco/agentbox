// Pure helpers for the MCP servers table: the Status words, the Auth cell, the
// row's next step and what "Sync all" does. Kept out of the page so they are
// unit-tested.
import type {
  McpCompareRowView,
  McpInstallTargetView,
  McpPullResultView,
  McpSendResultView,
  McpServerRecordView,
} from './api';

/** The Status column's words. */
export function statusLabel(
  row: McpCompareRowView | undefined,
  machine: string,
  online: boolean,
): string {
  if (!row) return 'Only on Hub';
  switch (row.status) {
    case 'same':
      return `On Hub and ${machine}`;
    case 'differs':
      return row.differs?.length ? `Differs (${row.differs.join(', ')})` : 'Differs';
    case 'local-only':
      return `Only on ${machine}`;
    case 'hub-only':
      return row.pcUnreadable ? `Only on Hub (${machine} has an unreadable entry)` : 'Only on Hub';
    default:
      return online ? `Not compared with ${machine}` : `${machine} offline`;
  }
}

export type AuthLabel = '' | 'Key set' | 'Key missing' | 'Connected' | 'Login needed' | 'Expired';

/** The Auth column: an OAuth state for a hub login, else whether every key is set. */
export function authLabel(rec: McpServerRecordView | undefined): AuthLabel {
  if (!rec) return '';
  if (rec.auth?.kind === 'oauth') {
    if (rec.auth.state === 'connected') return 'Connected';
    if (rec.auth.state === 'expired') return 'Expired';
    return 'Login needed';
  }
  if (rec.secrets.length === 0) return '';
  return rec.secrets.some((s) => !s.set) ? 'Key missing' : 'Key set';
}

export type RowAction = 'pull' | 'send' | 'connect' | 'set-key' | null;

/** The row's next step, as the Action column offers it. */
export function rowAction(
  row: McpCompareRowView | undefined,
  rec: McpServerRecordView | undefined,
  pcOnline: boolean,
): RowAction {
  const auth = authLabel(rec);
  if (auth === 'Key missing') return 'set-key';
  if (auth === 'Login needed' || auth === 'Expired') return 'connect';
  if (!pcOnline || !row) return null;
  if (row.status === 'local-only' || row.status === 'differs') return 'pull';
  if (row.status === 'hub-only') return 'send';
  return null;
}

/** The configs a send writes by default: the agents the server came from, else claude. */
export function defaultTargets(agents: readonly string[]): McpInstallTargetView[] {
  const known: McpInstallTargetView[] = ['claude', 'codex', 'opencode', 'mcp.json'];
  const picked = known.filter((t) => agents.includes(t));
  return picked.length > 0 ? picked : ['claude'];
}

export interface McpSyncPlan {
  pull: string[];
  /** Hub-only servers, each with the configs it goes to. */
  send: { name: string; targets: McpInstallTargetView[] }[];
  skipped: { name: string; reason: string }[];
}

/**
 * "Sync all": a machine-only server goes to the hub, a hub-only one to the
 * machine. A differing one is left for its row: neither side records when it
 * changed, so nothing says which copy is the one to keep.
 */
export function mcpSyncPlan(
  rows: readonly McpCompareRowView[],
  missingKey: ReadonlySet<string> = new Set(),
): McpSyncPlan {
  const plan: McpSyncPlan = { pull: [], send: [], skipped: [] };
  for (const r of rows) {
    if (r.status === 'local-only') plan.pull.push(r.name);
    else if (r.status === 'hub-only') {
      if (r.hub?.enabled === false) plan.skipped.push({ name: r.name, reason: 'off on the Hub' });
      else if (missingKey.has(r.name))
        plan.skipped.push({ name: r.name, reason: 'its key is not set' });
      else if (r.pcUnreadable)
        plan.skipped.push({ name: r.name, reason: 'replaces an entry: use its row' });
      else plan.send.push({ name: r.name, targets: defaultTargets(r.agents) });
    } else if (r.status === 'differs') {
      plan.skipped.push({ name: r.name, reason: 'differs: pick a side on its row' });
    }
  }
  return plan;
}

/** One line per result, for the notice under the toolbar. */
export function pullLine(r: McpPullResultView): string {
  if (r.status === 'imported') return `${r.name}: pulled to the Hub`;
  if (r.status === 'unchanged') return `${r.name}: already the same`;
  return `${r.name}: failed — ${r.reason ?? 'no reason given'}`;
}

export function sendLine(r: McpSendResultView, machine: string): string {
  if (r.status === 'failed') return `${r.name}: failed — ${r.reason ?? 'no reason given'}`;
  const parts = (r.targets ?? []).map(
    (t) => `${t.file} ${t.status}${t.reason ? ` (${t.reason})` : ''}`,
  );
  return `${r.name} on ${machine}: ${parts.join(', ') || 'nothing written'}`;
}

export function sendFailed(r: McpSendResultView): boolean {
  return (
    r.status === 'failed' ||
    (r.targets ?? []).some((t) => t.status === 'refused' || t.status === 'failed')
  );
}

/** The Server column's second line: transport and the url host or the command. */
export function serverTarget(transport: string, target: string): string {
  if (transport === 'stdio') return target;
  try {
    const u = new URL(target);
    return `${transport} ${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return `${transport} ${target}`;
  }
}

export type Decision = 'allow' | 'ask' | 'deny';

/** The `tools` policy the three-way controls describe: every listed tool in one list. */
export function policyOf(choices: Record<string, Decision>): {
  allow: string[];
  confirm: string[];
  deny: string[];
} {
  const out = { allow: [] as string[], confirm: [] as string[], deny: [] as string[] };
  for (const [name, d] of Object.entries(choices).sort(([a], [b]) => a.localeCompare(b))) {
    (d === 'allow' ? out.allow : d === 'ask' ? out.confirm : out.deny).push(name);
  }
  return out;
}
