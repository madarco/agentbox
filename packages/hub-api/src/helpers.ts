// Pure functions the browser needs without the contract: imported from
// `@agentbox/hub-api/helpers`, they bring no schema (and no zod) into a page's
// bundle. Keep it import-free.

/**
 * The name a NEW account gets for a typed one (`normalizeAccountName` in
 * `@agentbox/core`, restated for the browser): lowercased, runs of spaces or
 * `-` turned into `_`; null when it still isn't a name.
 */
export function newAccountName(typed: string): string | null {
  const name = typed
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return /^[a-z0-9](?:[a-z0-9_]{0,30}[a-z0-9])?$/.test(name) ? name : null;
}

/**
 * Mirrors `normalizeProjectSubdir` in @agentbox/config, which this package may
 * not import; `apps/hub/test/checkpoints-slice.test.ts` holds the two to the
 * same answers.
 */
export function normalizeProjectSubdirLocal(raw: string): string | null {
  const s = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (s.length === 0) return '';
  if (s.length > 512 || raw.startsWith('/') || /[\0-\x1f]/.test(s)) return null;
  const parts = s.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return parts.join('/');
}
