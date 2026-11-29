/**
 * Table rows for `agentbox perf` (docs/sandbox-benchmark-plan.md, Phase 4).
 * Pure: the command fetches, these format. The types are the parts of the hub's
 * `/api/v1/perf/*` payloads the CLI reads.
 */

export interface PerfSpread {
  n: number;
  p50: number | null;
  p90: number | null;
}

export interface PerfBootGroup {
  provider: string;
  size: string | null;
  location: string | null;
  ready: number;
  totalMs: PerfSpread;
}

export interface PerfFailureGroup {
  provider: string;
  ready: number;
  failed: number;
  configFailed: number;
  failureRate: number | null;
  errors: Record<string, number>;
  steps: Record<string, number>;
}

export interface PerfBootReport {
  minSamples: number;
  groups: PerfBootGroup[];
  failures: PerfFailureGroup[];
}

export interface PerfTurnGroup {
  agent: string;
  model: string | null;
  provider: string | null;
  location: string | null;
  turns: number;
  measured: number;
  tps: { p10: number; p50: number; p90: number } | null;
  errors: Record<string, number>;
  fatalErrors: number;
}

export interface PerfBoxRow {
  id: string;
  name: string | null;
  provider: string | null;
  minute: string;
  cpus: number;
  use?: number;
  busy: number;
  steal: number;
  throttled?: number;
  psi?: { cpu?: number; io?: number; mem?: number };
  memUsed?: number;
  activity: string;
  flags: string[];
  minutes: number;
  stalledMinutes: number;
  flagged: Record<string, number>;
  score?: { score: number; at: string };
}

export interface PerfBucket {
  minute: string;
  n: number;
  cpus: number;
  busy: { avg: number };
  steal: { avg: number };
  iow: { avg: number };
  use?: { avg: number };
  periods?: number;
  thr?: number;
  psi?: Partial<Record<'cpu' | 'io' | 'mem', { some: { avg: number } }>>;
  memAvailMiB?: { avg: number };
  memTotalMiB?: number;
  disk?: { rB: number; wB: number };
  tasks: Record<string, number>;
  agent: Record<string, number>;
}

const dash = '-';

export function secs(ms: number | null): string {
  if (ms === null) return dash;
  return ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}m` : `${(ms / 1000).toFixed(1)}s`;
}

function num(n: number | undefined, digits = 1): string {
  return n === undefined ? dash : n.toFixed(digits).replace(/\.0+$/, '');
}

function placement(g: {
  provider: string | null;
  size?: string | null;
  location: string | null;
}): string {
  return [g.provider ?? 'unknown', g.size ?? undefined, g.location ?? 'unknown']
    .filter(Boolean)
    .join(' ');
}

function topErrors(errors: Record<string, number>): string {
  const e = Object.entries(errors).sort((a, b) => b[1] - a[1]);
  return e.length ? e.map(([k, v]) => `${k}:${String(v)}`).join(' ') : dash;
}

export const BOOT_HEADERS = ['PLACEMENT', 'READY', 'BOOT P50', 'BOOT P90'];

export function bootRow(g: PerfBootGroup): string[] {
  return [
    placement(g),
    String(g.ready),
    // Below the minimum the count says why there is no percentile.
    g.totalMs.p50 === null ? `n=${String(g.totalMs.n)}` : secs(g.totalMs.p50),
    secs(g.totalMs.p90),
  ];
}

export const FAILURE_HEADERS = ['PROVIDER', 'READY', 'FAILED', 'RATE', 'WHY', 'FAILED AT'];

export function failureRow(g: PerfFailureGroup): string[] {
  return [
    g.provider,
    String(g.ready),
    g.configFailed ? `${String(g.failed)} (+${String(g.configFailed)} config)` : String(g.failed),
    g.failureRate === null ? dash : `${(g.failureRate * 100).toFixed(1)}%`,
    topErrors(g.errors),
    topErrors(g.steps),
  ];
}

export const TURN_HEADERS = [
  'AGENT',
  'MODEL',
  'PLACEMENT',
  'TURNS',
  'TOK/S P10/P50/P90',
  'API ERRORS',
];

export function turnRow(g: PerfTurnGroup, minSamples: number): string[] {
  return [
    g.agent,
    g.model ?? 'unknown',
    placement(g),
    `${String(g.turns)} (${String(g.measured)} measured)`,
    g.tps && g.measured >= minSamples
      ? `${num(g.tps.p10)} / ${num(g.tps.p50)} / ${num(g.tps.p90)}`
      : `n=${String(g.measured)}`,
    `${topErrors(g.errors)}${g.fatalErrors ? ` (${String(g.fatalErrors)} fatal)` : ''}`,
  ];
}

export const BOX_HEADERS = [
  'BOX',
  'PROVIDER',
  'NOW',
  'CPU%',
  'STEAL%',
  'THR%',
  'MEM%',
  'SCORE',
  'FLAGS',
  'STALLED',
];

export function boxRow(b: PerfBoxRow): string[] {
  return [
    b.name ?? b.id.slice(0, 12),
    b.provider ?? dash,
    b.activity,
    // The box's own cgroup CPU; without cgroup v2, the host view marked with `h`.
    b.use !== undefined ? num(b.use) : `${num(b.busy)}h`,
    num(b.steal),
    num(b.throttled),
    num(b.memUsed, 0),
    b.score ? String(Math.round(b.score.score)) : dash,
    b.flags.join(',') || dash,
    `${String(b.stalledMinutes)}/${String(b.minutes)} min`,
  ];
}

export const BUCKET_HEADERS = [
  'MINUTE',
  'N',
  'STATE',
  'CPU%',
  'STEAL%',
  'IOW%',
  'THR%',
  'PSI CPU/IO/MEM',
  'MEM%',
  'DISK R/W MB',
];

function state(b: PerfBucket): string {
  if ((b.tasks.boot ?? 0) > 0) return 'boot';
  if ((b.tasks.failed ?? 0) > 0) return 'failed';
  if ((b.agent.working ?? 0) > 0) return 'agent';
  return 'idle';
}

export function bucketRow(b: PerfBucket): string[] {
  const d = new Date(b.minute);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const psi = b.psi
    ? (['cpu', 'io', 'mem'] as const).map((k) => num(b.psi?.[k]?.some.avg)).join('/')
    : dash;
  return [
    hhmm,
    String(b.n),
    state(b),
    num(b.use?.avg ?? b.busy.avg),
    num(b.steal.avg),
    num(b.iow.avg),
    b.periods !== undefined && b.thr !== undefined
      ? num(b.periods > 0 ? (b.thr / b.periods) * 100 : 0)
      : dash,
    psi,
    b.memAvailMiB && b.memTotalMiB ? num((1 - b.memAvailMiB.avg / b.memTotalMiB) * 100, 0) : dash,
    b.disk ? `${num(b.disk.rB / 1e6)}/${num(b.disk.wB / 1e6)}` : dash,
  ];
}
