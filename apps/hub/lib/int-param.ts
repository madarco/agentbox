/** A query parameter as an integer at least `min`: `fallback` when absent or empty, null when invalid. */
export function intParam(raw: string | null, fallback: number, min = 0): number | null {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min ? n : null;
}
