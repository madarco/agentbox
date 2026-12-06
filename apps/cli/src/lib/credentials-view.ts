/**
 * How `agentbox credentials` shows accounts (docs/credentials-tui-plan.md):
 * the list table, the status cell and the `use` table. Pure, plain text; the
 * TUI draws the same cells in its bordered table.
 */
import type { HubApiAccount, HubApiAccountDefault } from '../control-plane/hub-api-client.js';

export const KIND_TEXT: Record<HubApiAccount['kind'], string> = {
  login: 'login',
  'setup-token': 'setup token',
  'api-key': 'API key',
};

/**
 * An account as typed, `<agent> <account>` (two arguments), as its parts, or
 * a message for the user. A single `agent/account` is still read: older tray
 * builds and scripts shell that form.
 */
export function parseAccountRef(agent: string, account?: string): { agent: string; id: string } {
  const got = account === undefined ? agent : `${agent} ${account}`;
  const usage = `expected <agent> <account>, e.g. claude work (got '${got}')`;
  if (account !== undefined) {
    if (!agent || agent.includes('/') || !account.trim() || account.includes('/')) {
      throw new Error(usage);
    }
    return { agent, id: account };
  }
  const slash = agent.indexOf('/');
  if (slash <= 0 || slash === agent.length - 1 || agent.indexOf('/', slash + 1) !== -1) {
    throw new Error(usage);
  }
  return { agent: agent.slice(0, slash), id: agent.slice(slash + 1) };
}

/** An account as a person reads and types it: `claude work`. */
export function accountRefText(agent: string, id: string): string {
  return `${agent} ${id}`;
}

/**
 * A subscription key as the API spells it (`claude/work`), the way a person
 * reads it (`claude work`); anything else as is.
 */
export function subscriptionText(key: string): string {
  const slash = key.indexOf('/');
  return slash > 0 ? `${key.slice(0, slash)} ${key.slice(slash + 1)}` : key;
}

/**
 * A subscription a person typed, `claude work` (or `claude/work`), as the
 * API's key `claude/work`; a bare account name as is.
 */
export function subscriptionKeyOf(typed: string): string {
  const parts = typed.trim().split(/\s+/);
  return parts.length === 2 ? `${parts[0]}/${parts[1]}` : typed.trim();
}

/** `email, plan` off the login; empty when it has none. */
export function identityText(a: Pick<HubApiAccount, 'identity'>): string {
  const i = a.identity;
  return [i?.email, i?.org, i?.plan].filter((p): p is string => typeof p === 'string').join(', ');
}

/** `5-hour 40%, Weekly 82%`; empty without data. */
export function limitsText(a: Pick<HubApiAccount, 'limits'>): string {
  const l = a.limits;
  if (!l || l.windows.length === 0) return '';
  const text = l.windows.map((w) => `${w.label} ${String(Math.round(w.pct))}%`).join(', ');
  return l.stale ? `${text} (stale)` : text;
}

/**
 * The account's status, worst first: `expired` (auth state `revoked`: a box had it
 * refused; renew it), `no secret`, `at limit`, `expiring`, `ok`.
 */
export function statusText(
  a: Pick<HubApiAccount, 'auth' | 'hasSecret' | 'limits'>,
  now = Date.now(),
): string {
  if (a.auth?.state === 'revoked') {
    const where = a.auth.box ? ` in ${a.auth.box}` : '';
    return `expired${where}${a.auth.since ? ` ${ago(a.auth.since, now)}` : ''}`;
  }
  if (!a.hasSecret) return 'no secret';
  if (a.limits?.atLimit) return 'at limit';
  if (a.auth?.state === 'expiring') {
    return `expiring${a.auth.since ? ` ${a.auth.since.slice(0, 10)}` : ''}`;
  }
  return 'ok';
}

function ago(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const min = Math.max(0, Math.round((now - t) / 60_000));
  if (min < 60) return `${String(min)}m ago`;
  if (min < 48 * 60) return `${String(Math.round(min / 60))}h ago`;
  return `${String(Math.round(min / 1440))}d ago`;
}

/** `project, global` / `global` / ''. */
export function defaultText(a: Pick<HubApiAccount, 'default'>): string {
  return [a.default?.project ? 'project' : '', a.default?.global ? 'global' : '']
    .filter(Boolean)
    .join(', ');
}

/** Accounts grouped by agent, the default login first, then by id. */
export function sortAccounts<T extends Pick<HubApiAccount, 'agent' | 'id'>>(
  accounts: readonly T[],
): T[] {
  return [...accounts].sort(
    (x, y) =>
      x.agent.localeCompare(y.agent) ||
      Number(y.id === 'default') - Number(x.id === 'default') ||
      x.id.localeCompare(y.id),
  );
}

export function formatTable(headers: readonly string[], rows: readonly string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: readonly string[]): string =>
    cells
      .map((c, i) => c.padEnd(widths[i]!))
      .join('  ')
      .trimEnd();
  return [line(headers), ...rows.map(line)].join('\n');
}

export const ACCOUNT_HEADERS = [
  'NAME',
  'KIND',
  'IDENTITY',
  'STATUS',
  'LIMITS',
  'DEFAULT',
  'BOXES',
] as const;

/**
 * The account's NAME cell: `agent id`, with its owner beside it on a hub with
 * accounts (`claude work_2 (bob)`), and a person's own default login as
 * `claude: bob's default`, never its id.
 */
export function accountName(a: HubApiAccount): string {
  if (a.personalDefault && a.owner) return `${a.agent}: ${a.owner.name}'s default`;
  const name = accountRefText(a.agent, a.id);
  return a.owner ? `${name} (${a.owner.name})` : name;
}

/** One account's cells, shared by the plain table and the TUI. */
export function accountCells(a: HubApiAccount, now = Date.now()): string[] {
  return [
    accountName(a),
    KIND_TEXT[a.kind] ?? a.kind,
    identityText(a),
    statusText(a, now),
    limitsText(a),
    defaultText(a),
    a.boxes.join(', '),
  ];
}

/** The status column's color: expired red, anything needing a look amber, ok green. */
export function statusTone(a: HubApiAccount): 'red' | 'yellow' | 'green' {
  if (a.auth?.state === 'revoked') return 'red';
  if (!a.hasSecret || a.limits?.atLimit || a.auth?.state === 'expiring') return 'yellow';
  return 'green';
}

/** The `credentials list` table. Scripts match its `ACCOUNT` header; the TUI says NAME. */
export function renderAccountsTable(accounts: readonly HubApiAccount[], now = Date.now()): string {
  return formatTable(
    ['ACCOUNT', ...ACCOUNT_HEADERS.slice(1)],
    sortAccounts(accounts).map((a) => accountCells(a, now)),
  );
}

const SOURCE_TEXT: Record<HubApiAccountDefault['source'], string> = {
  project: 'project setting',
  global: 'global setting',
  default: "the agent's default login",
};

/** The `credentials use` table: per agent, what a new box here gets and why. */
export function renderDefaultsTable(defaults: Record<string, HubApiAccountDefault>): string {
  return formatTable(
    ['AGENT', 'NEW BOXES USE', 'FROM', 'GLOBAL SETTING'],
    Object.entries(defaults)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([agent, d]) => [
        agent,
        accountRefText(agent, d.account),
        SOURCE_TEXT[d.source],
        d.source === 'project' && d.global ? accountRefText(agent, d.global) : '',
      ]),
  );
}
