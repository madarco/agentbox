/**
 * The box listing `agentbox ls` renders, sourced from the hub's public
 * `/api/v1/boxes` — the SAME wire the tray and web UI read, in BOTH modes (a
 * local hub or a remote control box; the only difference is the base URL + key).
 *
 * Why the API and not the local `~/.agentbox` files: `status.json` is written by
 * whichever relay a box reports to — on a remote hub that is the control box's
 * disk, not this laptop's — so the local files are NOT the source of truth for a
 * thin client. Each hub folds docker boxes, cloud boxes and in-flight `job:`
 * boxes into one shape (its `mapBox`/`mapRegistrationToBox`). With a control box
 * elsewhere, this machine's own hub is a second source for the boxes it runs
 * here (vz VMs, local docker), merged by {@link mergeListingSources}.
 *
 * Three constraints shape this:
 *   - `ls` must stay instant. One bounded round-trip; on timeout/offline we
 *     render the last successful listing from a cache file and say so.
 *   - A local hub that isn't running is auto-started (via the shared resolver) so
 *     the listing reflects current docker state — the single-path model makes the
 *     local hub the target, not a second reader of `state.json`.
 *   - `--live` is an opt-in, expensive hub-side refresh (`?live=1`): the hub, not
 *     the laptop, now holds the provider credentials to probe cloud state.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
// One implementation, shared with the provider packages — see reachability.ts
// for why a plain `fetch` can't be bounded here.
import { boxOwningHubIsLocal, isLoopbackUrl, type BoxRecord } from '@agentbox/core';
import { deadlineFetch, hostReachable } from '@agentbox/sandbox-cloud';
import { HubApiClient, HubApiError, type HubApiBox } from './hub-api-client.js';
import type { HubName, HubTargetEntry } from './hub-targets.js';

export { hostReachable };

/** Bound on reaching a hub, and on this machine's hub answering. `ls` is interactive — never stall it. */
const HUB_LIST_TIMEOUT_MS = 1500;

/**
 * Bound on a control box answering once its host accepted the connection. A
 * busy Mac (a vz box booting) plus TLS over the internet went past 1.5 s, and
 * `ls` called a working control box unreachable; a dead host still fails at the
 * connect, within {@link HUB_LIST_TIMEOUT_MS}.
 */
const HUB_LIST_REMOTE_ANSWER_MS = 5000;

/**
 * Bound on a `--live` listing. The hub probes each cloud box's SDK state, so the
 * ceiling has to cover several sequential-ish provider round-trips, not one HTTP
 * call — `--live` is the explicit opt-in slow path.
 */
const HUB_LIST_LIVE_TIMEOUT_MS = 20_000;

/**
 * How long a fetched listing is reused within one process.
 *
 * `ls --watch` redraws every 2s by default, and each redraw rebuilds the row set
 * — so without this, watching would probe + fetch the hub 30x a minute per
 * viewer, and every tick's redraw would wait on the network. Box membership
 * changes on human timescales, so serving a few seconds' old listing to a redraw
 * costs nothing. A one-shot `ls` starts a fresh process and so always fetches.
 * The memo is bypassed entirely under `--live` — each redraw must re-probe.
 */
const HUB_LIST_MEMO_MS = 10_000;

/**
 * How long a FAILED lookup is reused. Much shorter than a success: memoizing
 * "unreachable" is only meant to stop a watch loop re-probing a down hub every
 * tick, but caching it as long as a success would keep boxes hidden for 10s after
 * the hub comes back. This retries every other tick or so at the default 2s
 * interval, which recovers promptly without hammering.
 */
const HUB_LIST_FAIL_MEMO_MS = 3_000;

/** A hub a listing came from. `name` is `local` (this machine) or `remote` (a control box). */
export interface ListingHub {
  name: HubName;
  url: string;
  mode: 'local' | 'remote';
}

/**
 * Where the last successful listing of `hub` is cached for the offline path: one
 * file per hub, `hub-boxes-cache.<key>.json`, keyed `local` for this machine's
 * hub and by the first 12 hex of `sha256(url)` otherwise. Token-free.
 */
export function hubBoxesCachePath(hub: Pick<ListingHub, 'name' | 'url'>): string {
  const key =
    hub.name === 'local'
      ? 'local'
      : createHash('sha256').update(hub.url).digest('hex').slice(0, 12);
  return join(homedir(), '.agentbox', `hub-boxes-cache.${key}.json`);
}

/** The single-hub cache file before per-hub files: read once as the configured hub's. */
export function legacyHubBoxesCachePath(): string {
  return join(homedir(), '.agentbox', 'hub-boxes-cache.json');
}

// ── The API listing (`agentbox ls`) ────────────────────────────────────────

/** The listing of ONE hub. */
export interface HubListing {
  hub: ListingHub;
  boxes: HubApiBox[];
  /** True when these came from the cache because the hub didn't answer. */
  stale: boolean;
  /**
   * Why the listing is stale, when it isn't simply unreachable. `no-token` means
   * a control box IS configured but we have no API key for it — the user needs to
   * know that, rather than watch their hub boxes quietly vanish.
   */
  reason?: 'no-token' | 'unauthorized';
  /** The hub that answered 401, for the `unauthorized` hint. */
  hubUrl?: string;
  /**
   * ISO time the listing was fetched (the cache's write time when `stale`).
   * Undefined when the hub didn't answer and there was no cache — we have no
   * listing at all, rather than an old one.
   */
  fetchedAt?: string;
  /**
   * The hub this listing actually came from, with its key. `ls` needs it to build
   * box-scoped hub links — the `(VNC)` OSC-8 target, which the hub redirects to a
   * freshly minted signed URL at click time.
   *
   * Undefined on the stale/cache path by design: the token is deliberately never
   * written to the cache file, and a link into a hub we just failed to reach
   * would only fail again on click.
   */
  target?: { url: string; apiKey: string; mode: 'local' | 'remote' };
}

/** A listed box tagged with the hub that listed it (`ls --json` prints the tag). */
export type ListedHubBox = HubApiBox & { hub: { name: HubName; url: string } };

/**
 * Every hub's listing: `sources` in order, the configured hub first, and `boxes`
 * the flattened, tagged set. One source is today's single-hub `ls`.
 */
export interface BoxListing {
  sources: HubListing[];
  boxes: ListedHubBox[];
}

interface BoxCacheFile {
  version: 1;
  fetchedAt: string;
  boxes: HubApiBox[];
}

/**
 * Merge per-hub listings. Pure. With a single source it only tags. With several
 * (a control box elsewhere plus this machine's hub):
 *   - a `local` source keeps only the boxes this machine's hub runs itself:
 *     `hostedHere === true`, or `ownedHere(box)` when an older hub sends no
 *     `hostedHere`. The local hub also lists copies adopted from the control box;
 *     those belong to the remote source.
 *   - an id both list is the remote's row.
 *   - a secondary source left with no rows is dropped unless it is stale, so a
 *     local hub with nothing of its own leaves `ls` as it was.
 */
export function mergeListingSources(
  sources: readonly HubListing[],
  ownedHere: (box: HubApiBox) => boolean = () => false,
): BoxListing {
  const multi = sources.length > 1;
  const remoteIds = new Set(
    sources.filter((s) => s.hub.name !== 'local').flatMap((s) => s.boxes.map((b) => b.id)),
  );
  const kept: HubListing[] = [];
  sources.forEach((source, i) => {
    if (!multi || source.hub.name !== 'local') {
      kept.push(source);
      return;
    }
    const boxes = source.boxes.filter(
      (b) => (b.hostedHere ?? ownedHere(b)) === true && !remoteIds.has(b.id),
    );
    if (i > 0 && boxes.length === 0 && !source.stale) return;
    kept.push({ ...source, boxes });
  });
  return {
    sources: kept,
    boxes: kept.flatMap((s) =>
      s.boxes.map((b) => ({ ...b, hub: { name: s.hub.name, url: s.hub.url } })),
    ),
  };
}

/** True when any source of the listing came from a cache or has no answer. */
export function listingStale(listing: BoxListing): boolean {
  return listing.sources.some((s) => s.stale);
}

/** In-process memo of the last non-live listing (see {@link HUB_LIST_MEMO_MS}). */
let apiMemo: { at: number; listing: BoxListing } | null = null;

/**
 * Fetch every hub's boxes over `/api/v1/boxes` and merge them
 * ({@link mergeListingSources}). Each hub falls back to its own cache file when
 * it can't be reached, so a control box that is down or refuses this computer
 * no longer empties `ls`: this machine's boxes stay live. Never throws.
 *
 * This machine's hub is asked beside a control box only when it already runs or
 * owns boxes here (`localBoxes > 0`); it is started only in the second case.
 * Both are fetched in parallel, each with its own deadline.
 *
 * `quiet`: never start a stopped local hub (and so never print its spinner).
 * For read-only callers whose stdout must stay machine-readable, such as
 * `status --inspect --json`. Its listing is not memoized, so a later non-quiet
 * call in the same process still gets the autostarted, fresh one.
 */
export async function fetchBoxListing(
  opts: { url?: string; live?: boolean; quiet?: boolean } = {},
): Promise<BoxListing> {
  if (!opts.live) {
    const ttl = apiMemo && listingStale(apiMemo.listing) ? HUB_LIST_FAIL_MEMO_MS : HUB_LIST_MEMO_MS;
    if (apiMemo && Date.now() - apiMemo.at < ttl) return apiMemo.listing;
  }
  const { resolveHubTargets } = await import('./hub-targets.js');
  // Imported once, before the two fetches run side by side.
  const { resolveHubApiTarget } = await import('../commands/control-plane.js');
  const targets = await resolveHubTargets(opts.url).catch(() => null);
  const [primary, local] = targets ?? [];
  const fetches: Promise<HubListing | null>[] = [
    fetchPrimarySource(primary ?? null, resolveHubApiTarget, opts),
  ];
  if (local) fetches.push(fetchLocalSource(local, resolveHubApiTarget, opts));
  const sources = (await Promise.all(fetches)).filter((s): s is HubListing => s !== null);
  const ownedHere = local ? await stateOwnership() : undefined;
  // `--hub local` over a control box: this Mac's state.json also holds the
  // records of boxes the control box runs, which are not this hub's to list.
  const { localHubSelected } = await import('./hub-selection.js');
  const lone = !local && localHubSelected() ? await withoutMirrors(sources) : sources;
  const listing = mergeListingSources(lone, ownedHere);
  if (!(opts.live || opts.quiet)) apiMemo = { at: Date.now(), listing };
  return listing;
}

/**
 * The configured hub's listing — the whole of `ls` before local boxes could sit
 * beside a control box, and still its first section. `probe` is its target entry,
 * null when it could not be resolved.
 */
type ApiTargetResolver = (
  url: string | undefined,
  opts: { quiet?: boolean; preferLocal?: boolean },
) => Promise<{ url: string; apiKey: string } | null>;

async function fetchPrimarySource(
  probe: HubTargetEntry | null,
  resolveHubApiTarget: ApiTargetResolver,
  opts: { url?: string; live?: boolean; quiet?: boolean },
): Promise<HubListing> {
  const hub: ListingHub = {
    name: probe?.name ?? 'local',
    url: probe?.url ?? '',
    mode: probe?.mode ?? 'local',
  };
  // A configured control box we have no API key for: say so, rather than dropping
  // every hub box from `ls` with no hint. A local hub always resolves a token.
  if (probe && probe.mode === 'remote' && !probe.token) {
    return { hub, boxes: [], stale: true, reason: 'no-token' };
  }
  // Resolve the API target (autostarts a local hub that isn't running, so `ls`
  // reflects current docker state). Null on a remote missing its key, or a local
  // hub that failed to start — both fall through to the cache below.
  const target = await resolveHubApiTarget(opts.url, { quiet: opts.quiet }).catch(() => null);
  if (target) {
    try {
      const fresh = await fetchFrom(target, opts.live);
      if (fresh) {
        await writeBoxCache(hub, fresh, true).catch(() => {});
        return {
          hub,
          ...fresh,
          stale: false,
          target: {
            ...target,
            // A failed probe must not stamp a control box's listing local.
            mode: probe?.mode ?? (isLoopbackUrl(target.url) ? 'local' : 'remote'),
          },
        };
      }
    } catch (err) {
      // A 401 from a remote hub is an answer, not an outage: this computer was
      // revoked (or never enrolled). Showing the cache as "hub unreachable" would
      // hide that, so `ls` fails with the re-login hint instead.
      if (err instanceof HubApiError && err.status === 401 && probe?.mode === 'remote') {
        return { hub, boxes: [], stale: true, reason: 'unauthorized', hubUrl: target.url };
      }
      // anything else: fall through to the cache
    }
  }
  return fromCache(hub, true);
}

/**
 * This machine's hub beside a control box: asked when it owns boxes here
 * (`localBoxes > 0`, started if stopped unless `quiet`), or when it already runs.
 * Null when it owns nothing here and does not answer: a thin client pays one
 * refused loopback connect and shows no section.
 */
async function fetchLocalSource(
  local: HubTargetEntry,
  resolveHubApiTarget: ApiTargetResolver,
  opts: { live?: boolean; quiet?: boolean },
): Promise<HubListing | null> {
  const hub: ListingHub = { name: 'local', url: local.url, mode: local.mode };
  const owns = (local.localBoxes ?? 0) > 0;
  const target = await resolveHubApiTarget(undefined, {
    preferLocal: true,
    quiet: opts.quiet || !owns,
  }).catch(() => null);
  if (target) {
    try {
      const fresh = await fetchFrom(target, opts.live);
      if (fresh) {
        await writeBoxCache(hub, fresh, false).catch(() => {});
        return { hub, ...fresh, stale: false, target: { ...target, mode: local.mode } };
      }
    } catch {
      // fall through to the cache
    }
  }
  return owns ? fromCache(hub, false) : null;
}

/**
 * One bounded `/api/v1/boxes` round-trip, or null when the host does not answer
 * within the deadline. Throws a {@link HubApiError} the hub returned.
 */
async function fetchFrom(
  target: { url: string; apiKey: string },
  live: boolean | undefined,
): Promise<{ boxes: HubApiBox[]; fetchedAt: string } | null> {
  // The client loads the hub contract lazily on its first call. Load it before the
  // clock starts: on a cold or busy machine that import alone can outlast the ceiling,
  // and `ls` would show a reachable hub's cache as stale (or miss a 401).
  await import('./hub-contract-client.js');
  const ceiling = live ? HUB_LIST_LIVE_TIMEOUT_MS : HUB_LIST_TIMEOUT_MS;
  const deadline = Date.now() + ceiling;
  const remaining = (): number => deadline - Date.now();
  // Probe the host before fetching: an unreachable hub must not delay `ls`, and
  // a `fetch` cannot be made to give up on a TCP connect (undici holds the
  // connecting socket until its own 10s connectTimeout). A socket we open
  // ourselves, we can destroy — see reachability.ts.
  if (!(await hostReachable(target.url, remaining())) || remaining() <= 0) return null;
  const answerMs = live || isLoopbackUrl(target.url) ? remaining() : HUB_LIST_REMOTE_ANSWER_MS;
  const client = new HubApiClient({
    ...target,
    fetchImpl: deadlineFetch(AbortSignal.timeout(answerMs)),
  });
  const boxes = await client.listBoxes({ live });
  return { boxes, fetchedAt: new Date().toISOString() };
}

/** A hub's cached listing marked stale, or an empty stale one with no cache. */
async function fromCache(hub: ListingHub, configured: boolean): Promise<HubListing> {
  const cached = await readBoxCache(hub, configured);
  // No cache either: we know nothing about the hub's boxes right now. Say that,
  // rather than presenting an empty list as a fresh answer.
  if (!cached) return { hub, boxes: [], stale: true };
  return { hub, boxes: cached.boxes, stale: true, fetchedAt: cached.fetchedAt };
}

/**
 * The ownership predicate over this machine's state.json, for rows from a local
 * hub too old to send `hostedHere`. A row with no record (an in-flight create)
 * is judged by its provider.
 */
async function stateOwnership(): Promise<(box: HubApiBox) => boolean> {
  const { readState } = await import('@agentbox/sandbox-core');
  const state = await readState().catch(() => ({ boxes: [] as BoxRecord[] }));
  const byId = new Map(state.boxes.map((r) => [r.id, r] as const));
  return (b) => boxOwningHubIsLocal(byId.get(b.id) ?? { provider: b.provider });
}

/**
 * Drop the rows whose state.json record belongs to a control box (a box this
 * machine created through one keeps a local record for the relay and git).
 */
async function withoutMirrors(sources: HubListing[]): Promise<HubListing[]> {
  const { readState } = await import('@agentbox/sandbox-core');
  const state = await readState().catch(() => ({ boxes: [] as BoxRecord[] }));
  const mirrored = new Set(
    state.boxes
      .filter((r) => r.cloud?.topology === 'control-plane' && r.cloud.hostSeeded !== true)
      .map((r) => r.id),
  );
  return sources.map((s) => ({ ...s, boxes: s.boxes.filter((b) => !mirrored.has(b.id)) }));
}

/**
 * Write a hub's cache file. For the configured hub the pre-per-hub file is
 * removed once its successor exists: it was read once, as this hub's.
 */
async function writeBoxCache(
  hub: ListingHub,
  fresh: { boxes: HubApiBox[]; fetchedAt: string },
  configured: boolean,
): Promise<void> {
  const path = hubBoxesCachePath(hub);
  await mkdir(dirname(path), { recursive: true });
  const data: BoxCacheFile = { version: 1, fetchedAt: fresh.fetchedAt, boxes: fresh.boxes };
  await writeFile(path, JSON.stringify(data), { mode: 0o600 });
  if (configured) await rm(legacyHubBoxesCachePath(), { force: true }).catch(() => {});
}

async function readBoxCache(hub: ListingHub, configured: boolean): Promise<BoxCacheFile | null> {
  const own = await readCacheFile(hubBoxesCachePath(hub));
  if (own || !configured) return own;
  return readCacheFile(legacyHubBoxesCachePath());
}

async function readCacheFile(path: string): Promise<BoxCacheFile | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as BoxCacheFile;
    if (parsed.version !== 1 || !Array.isArray(parsed.boxes)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Human age of a cached listing, e.g. `3m ago`. */
export function cacheAge(fetchedAt: string, now = Date.now()): string {
  const ms = Math.max(0, now - Date.parse(fetchedAt));
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${String(mins)}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${String(hours)}h ago`;
  return `${String(Math.floor(hours / 24))}d ago`;
}
