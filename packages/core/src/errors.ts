/**
 * Provider-neutral box-resolution errors. Thrown by the box-ref resolver and
 * caught by the CLI's lifecycle error handler. They carry the query (and, for
 * the ambiguous case, the candidate records) so the CLI can render a useful
 * hint.
 */

import type { BoxRecord } from './box-record.js';

/**
 * Marker class for expected, actionable failures that the CLI should render
 * to the user as a clean message (no stack trace) — e.g. "you skipped a
 * required `agentbox prepare` step". The top-level CLI catch in
 * `apps/cli/src/index.ts` detects this via `instanceof` and falls back to the
 * `name` field so bundling / dual-publish boundaries can't lose the marker.
 */
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingError';
  }
}

/**
 * A capability the box's provider does not have, or a precondition the request
 * did not meet: a refusal before any work, not a failure of it. Keeps the
 * `UserFacingError` name (the CLI catch keys off it) and carries `refusal` so
 * the hub keeps it out of the lifecycle failure rates (benchmark Phase 1).
 */
export class RefusalError extends UserFacingError {
  readonly refusal = true;
}

/** True for a {@link RefusalError}, across bundling boundaries too. */
export function isRefusalError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { refusal?: unknown }).refusal === true;
}

export class BoxNotFoundError extends Error {
  constructor(public readonly query: string) {
    super(`no agentbox matches "${query}"`);
    this.name = 'BoxNotFoundError';
  }
}

export class AmbiguousBoxError extends Error {
  constructor(
    public readonly query: string,
    public readonly matches: BoxRecord[],
  ) {
    const ids = matches.map((m) => m.id).join(', ');
    super(`"${query}" matches multiple boxes: ${ids}`);
    this.name = 'AmbiguousBoxError';
  }
}
