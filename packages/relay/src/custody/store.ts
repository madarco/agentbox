/**
 * Custody — the control box's copy of what a box needs but the box may not
 * mint for itself: agent login credentials, per-project secrets/envs, and the
 * per-box SSH key material a host minted. The PC stays the source of truth
 * (roadmap §4, "custody + reach"); this is the copy the always-on hub holds so
 * a box created from either side is usable from both.
 *
 * The seam is deliberately **path-and-bytes shaped** — no file handles, no
 * streams, no directory semantics leaking through — so the filesystem backend
 * can be swapped for a blob store (key = path, `sha256` = object metadata)
 * without touching a caller. Payloads are small by construction (credentials,
 * `.env` files, SSH keys); the relay's 1 MiB body cap is the ceiling.
 */

import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { custodyPathProblem, custodySegments } from '@agentbox/core';
import { agentIds } from '@agentbox/sandbox-core';

/**
 * Top-level custody scopes, from `@agentbox/core` (one copy of the rules for the
 * relay and the hub routes). `prepared` holds each provider's bake record
 * (`<provider>-prepared.json`), so a base baked on either side is visible to
 * both. `skills` is the hub's skills library (docs/hub-skills-plan.md). `users`
 * and `orgs` are the per-person and per-organization slots (`custody-slots.ts`
 * in core).
 */
export { CUSTODY_SCOPES, type CustodyScope } from '@agentbox/core';

/** Metadata for one stored entry. `sha256` is the ONLY change signal (never `updatedAt`). */
export interface CustodyEntry {
  /** Custody-relative path, e.g. `agents/claude/.credentials.json`. */
  path: string;
  size: number;
  /** Hex sha256 of the stored bytes. */
  sha256: string;
  /** POSIX mode of the stored value (filesystem backend: 0o600). */
  mode: number;
  /** ISO timestamp of the last *write*. Informational — hash-skipped puts leave it alone. */
  updatedAt: string;
}

/** {@link CustodyStore.put} result. `changed: false` means the bytes were already there. */
export interface CustodyPutResult extends CustodyEntry {
  changed: boolean;
}

export interface CustodyStore {
  /**
   * Store `data` at `path`. Content-addressed skip: when the stored bytes
   * already hash to the same digest, nothing is written and `changed` is false.
   */
  put(path: string, data: Buffer): Promise<CustodyPutResult>;
  /** Fetch bytes + metadata, or null when absent. */
  get(path: string): Promise<{ entry: CustodyEntry; data: Buffer } | null>;
  /** Metadata only (the value never leaves the store). */
  stat(path: string): Promise<CustodyEntry | null>;
  /** The manifest: every entry whose path starts with `prefix` (all entries when omitted). */
  list(prefix?: string): Promise<CustodyEntry[]>;
  /** Remove one entry. Returns false when it wasn't there. */
  delete(path: string): Promise<boolean>;

  /**
   * Streaming counterparts of {@link put} / {@link get}, for payloads too large
   * to hold in memory twice.
   *
   * The rest of this seam is deliberately path-and-bytes shaped, and for
   * credentials / `.env` / SSH keys — all small by construction — that is the
   * right contract. A project's `carry:` material breaks the assumption: it is
   * whatever the user asked to be copied into their box, bounded only by
   * `box.cpMaxBytes` (100 MiB). Buffering that as base64 inside a JSON envelope
   * costs roughly six times the payload in peak memory on both ends, which a
   * 4 GB control box does not have to spare.
   *
   * So this pair is the explicit escape hatch rather than a replacement:
   * `put`/`get` stay the simple API, these carry the big objects.
   */
  putStream(path: string, body: Readable, opts?: { maxBytes?: number }): Promise<CustodyPutResult>;
  /**
   * Stream bytes out. Returns the metadata plus a readable, or null when absent.
   * The caller MUST consume or destroy `data`.
   */
  getStream(path: string): Promise<{ entry: CustodyEntry; data: Readable } | null>;
  /**
   * Up to `length` bytes from `offset`, plus the entry's total size; null when
   * absent. Optional: a backend without it is read whole and sliced. Lets a
   * caller serve a large object in bounded pieces (a skill tarball to a cloud
   * box, whose bridge caps each answer at 1 MiB) without re-reading it per piece.
   */
  readRange?(
    path: string,
    offset: number,
    length: number,
  ): Promise<{ data: Buffer; size: number } | null>;
}

/** Thrown by {@link CustodyStore.putStream} when the body exceeds `maxBytes`. */
export class CustodyTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`payload exceeds the custody blob cap of ${String(maxBytes)} bytes`);
    this.name = 'CustodyTooLargeError';
  }
}

/** A rejected custody path (bad scope, traversal, illegal segment). Handlers map this to 400. */
export class CustodyPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CustodyPathError';
  }
}

/** Hex sha256 of `data` — the store's change signal and the CLI's skip check. */
export function custodyDigest(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Validate + canonicalize a custody path. Fail-closed: every segment must be a
 * plain name (`.`/`..` and separators rejected, so no traversal can escape the
 * root even before the backend resolves it), the first segment must be a known
 * scope, and an agent segment must name an agent the registry knows.
 */
export function normalizeCustodyPath(raw: string): string {
  const segments = custodySegments(raw);
  // Registry, not a hand-copied list: a local one silently rejected every agent
  // added after it was written.
  const problem = custodyPathProblem(segments, { agentIds: agentIds() });
  if (problem) throw new CustodyPathError(problem);
  return segments.join('/');
}

/**
 * Validate a manifest prefix. Looser than a full path (a bare scope like
 * `agents` or a partial `boxes/abc` is legal) but the same anti-traversal rules
 * apply, so a listing can never walk out of the root.
 */
export function normalizeCustodyPrefix(raw: string): string {
  const segments = custodySegments(raw);
  const problem = custodyPathProblem(segments, { prefix: true });
  if (problem) throw new CustodyPathError(problem);
  return segments.join('/');
}
