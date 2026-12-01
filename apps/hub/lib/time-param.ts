const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** A duration back from `now` (`30m`, `24h`, `7d`, `2w`), or an ISO-8601 time; null for anything else (a bare `7`). */
export function timeParam(raw: string, now: number): number | null {
  const v = raw.trim();
  const rel = /^(\d+)([mhdw])$/.exec(v);
  if (rel) return now - Number(rel[1]) * UNIT_MS[rel[2]!]!;
  if (!/^\d{4}-\d{2}-\d{2}/.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}
