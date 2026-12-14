/**
 * Share a provider's **bake state** (`~/.agentbox/<provider>-prepared.json`)
 * between the PC and the control box, via custody's `prepared/` scope.
 *
 * Baking a cloud base (`agentbox prepare --provider hetzner|vercel|e2b|…`) takes
 * minutes and produces a provider-side snapshot that any machine with the
 * provider's API key can boot. But the record of it is per-machine, so a base
 * baked on the control box still looks unbaked to the PC (and vice versa) — each
 * side re-bakes the same thing, and ends up with a different snapshot.
 *
 * Conflict policy is mechanical: **fingerprint-match wins.** A custody record is
 * adopted only if its `base.contextSha256` equals the fingerprint this CLI
 * computes for the same provider. A mismatch means the other side baked from a
 * different build context (a different CLI/runtime), so its snapshot is not the
 * base we'd bake — it is ignored and the normal re-bake proceeds. There is no
 * "newest wins" race: content decides.
 *
 * Everything here is best-effort and offline-safe. The pull runs only where the
 * alternative is a multi-minute bake, so it needs no TTL or caching; a control
 * box that predates the `prepared` scope answers 400, which is treated like 404.
 */
import { readPreparedStateRaw, writePreparedStateRaw } from '@agentbox/sandbox-core';
import type { PreparedProviderKind } from '@agentbox/sandbox-core';
import { deadlineFetch, hostReachable } from './reachability.js';

/** Bound on a bake-record round-trip once the control box is known to be up. */
const PREPARED_FETCH_MS = 10_000;

/** The subset of `PreparedBaseSnapshot` this module reasons about. */
export interface PreparedRecord {
  schema?: number;
  base?: { contextSha256?: string; imageRef?: unknown; createdAt?: string };
}

export interface PreparedSyncTarget {
  controlPlaneUrl: string;
  adminToken: string;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /**
   * The provider's `preparedBaseExists`: a record whose base is gone at the
   * provider is not adopted (adopting it would skip the bake and leave every
   * create failing on a missing snapshot). Absent: not checked.
   */
  baseExists?: (record: unknown, variant?: string) => Promise<boolean | undefined>;
}

/** Custody path holding a provider's bake record. */
export function preparedCustodyPath(provider: PreparedProviderKind): string {
  return `prepared/${provider}.json`;
}

/**
 * A deadline-bound fetch for the control box, or null when it isn't reachable.
 *
 * Bake sharing is best-effort and runs inside `prepare` — a down control box
 * must not stall it. A caller-supplied `fetchImpl` (tests) is used as-is.
 */
async function reachableFetch(target: PreparedSyncTarget): Promise<typeof fetch | null> {
  if (target.fetchImpl) return target.fetchImpl;
  if (!(await hostReachable(target.controlPlaneUrl))) return null;
  return deadlineFetch(AbortSignal.timeout(PREPARED_FETCH_MS));
}

/**
 * Upload this machine's bake record for `provider`. No-op when nothing is baked
 * locally. Hash-skipped by the store itself (`put` reports `changed`).
 * Best-effort: returns false rather than throwing.
 */
export async function pushPreparedToCustody(
  provider: PreparedProviderKind,
  target: PreparedSyncTarget,
): Promise<boolean> {
  const log = target.log ?? (() => {});
  const local = readPreparedStateRaw(provider) as PreparedRecord | null;
  if (!local?.base) return false;
  const fetchImpl = await reachableFetch(target);
  if (!fetchImpl) return false;
  const url = `${target.controlPlaneUrl.replace(/\/+$/, '')}/admin/custody/${preparedCustodyPath(provider)}`;
  try {
    const res = await fetchImpl(url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${target.adminToken}`,
      },
      body: JSON.stringify({
        data: Buffer.from(JSON.stringify(forSharing(local)), 'utf8').toString('base64'),
      }),
    });
    if (!res.ok) {
      log(
        `prepared: could not share the ${provider} bake with the control box (${String(res.status)})`,
      );
      return false;
    }
    log(`prepared: shared the ${provider} bake with the control box`);
    markShared(provider, local);
    return true;
  } catch (err) {
    log(
      `prepared: could not share the ${provider} bake (${err instanceof Error ? err.message : String(err)})`,
    );
    return false;
  }
}

/**
 * The record as another machine receives it: without the `shared` marks, which
 * say what THIS machine pushed and mean nothing anywhere else.
 */
function forSharing(local: PreparedRecord): PreparedRecord {
  const copy = JSON.parse(JSON.stringify(local)) as PreparedRecord & {
    variants?: Record<string, Record<string, unknown>>;
  };
  if (copy.base) delete (copy.base as Record<string, unknown>).shared;
  for (const v of Object.values(copy.variants ?? {})) delete v.shared;
  return copy;
}

/**
 * Mark this machine's record of the base it just pushed as shared: the control
 * box may boot it from now on, so this machine's later bakes must never reap it
 * (`mayReapSuperseded`). Only when the record still names the base that was
 * pushed (a bake may have replaced it meanwhile). Best-effort.
 */
function markShared(provider: PreparedProviderKind, pushed: PreparedRecord): void {
  try {
    type Rec = PreparedRecord & { variants?: Record<string, Record<string, unknown>> };
    const cur = readPreparedStateRaw(provider) as Rec | null;
    if (!cur) return;
    const sent = pushed as Rec;
    const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
    let changed = false;
    // The base and every variant that travelled: the control box may boot any of them.
    if (cur.base && sent.base && same(cur.base, sent.base)) {
      (cur.base as Record<string, unknown>).shared = true;
      changed = true;
    }
    for (const [key, entry] of Object.entries(cur.variants ?? {})) {
      if (sent.variants?.[key] && same(entry, sent.variants[key])) {
        entry.shared = true;
        changed = true;
      }
    }
    if (changed) writePreparedStateRaw(provider, cur);
  } catch {
    /* the push itself succeeded; a missing mark only loses the reap guard */
  }
}

/**
 * The one write this needs from a custody store, structurally typed so this
 * package doesn't take a dependency on `@agentbox/relay` to name it.
 */
export interface PreparedCustodyWriter {
  put(path: string, data: Buffer): Promise<unknown>;
}

/**
 * Record this machine's bake in a custody store it can write to DIRECTLY.
 *
 * The HTTP push above is for a PC talking to its control box. A control box has
 * no control box of its own — `relay.controlPlaneUrl` is unset there precisely
 * because it *is* the control plane — so that path resolves to nothing and its
 * bakes never become shareable, silently. It owns the custody store on its own
 * disk; write to it.
 */
export async function writePreparedToCustodyStore(
  provider: PreparedProviderKind,
  store: PreparedCustodyWriter,
  log: (line: string) => void = () => {},
): Promise<boolean> {
  const local = readPreparedStateRaw(provider) as PreparedRecord | null;
  if (!local?.base) return false;
  await store.put(
    preparedCustodyPath(provider),
    Buffer.from(JSON.stringify(forSharing(local)), 'utf8'),
  );
  log(`prepared: recorded the ${provider} bake in custody`);
  return true;
}

export interface PullPreparedResult {
  /** True when a matching record was fetched and written to local prepared-state. */
  adopted: boolean;
  /**
   * The adopted record, so the caller can mirror the config pin a real bake
   * writes (`box.image<Provider>`) — some providers resolve their base from that
   * key, not from prepared-state, and would ignore an adopted record otherwise.
   */
  record?: PreparedRecord;
  /** Set when a record was found but its build context differs from ours. */
  mismatch?: { stored: string; current: string };
  /** The record matched, but the base it names is gone at the provider. */
  gone?: boolean;
}

/**
 * Adopt the control box's bake record for `provider` when it was built from the
 * build context `nativeFingerprint` describes.
 *
 * `nativeFingerprint` MUST be the raw (native-mode) context hash — the npm fold
 * derives from it, so one probe covers both install modes; passing an already
 * folded hash would make the npm case unmatchable. Undefined → we can't compare,
 * so nothing is adopted: booting from an unverifiable base is worse than re-baking.
 */
export async function pullPreparedFromCustody(
  provider: PreparedProviderKind,
  nativeFingerprint: string | undefined,
  target: PreparedSyncTarget,
): Promise<PullPreparedResult> {
  const log = target.log ?? (() => {});
  if (!nativeFingerprint) return { adopted: false };
  const fetchImpl = await reachableFetch(target);
  if (!fetchImpl) return { adopted: false };
  const url = `${target.controlPlaneUrl.replace(/\/+$/, '')}/admin/custody/${preparedCustodyPath(provider)}`;
  try {
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${target.adminToken}` },
    });
    // 404: nothing shared. 400: a control box older than the `prepared` scope,
    // which rejects the path — same outcome, nothing to adopt.
    if (res.status === 404 || res.status === 400) return { adopted: false };
    if (!res.ok) return { adopted: false };
    const body = (await res.json()) as { data?: string };
    if (typeof body.data !== 'string') return { adopted: false };
    const record = JSON.parse(Buffer.from(body.data, 'base64').toString('utf8')) as PreparedRecord;
    const stored = record.base?.contextSha256;
    if (!stored) return { adopted: false };
    // A plain equality now that the AGENTLESS base no longer folds any agent
    // setting into its fingerprint: the two sides bake the same base from the
    // same context whatever their `claude.install` is, so there is one hash to
    // compare rather than a set of candidates to try.
    if (stored !== nativeFingerprint) {
      // The other side baked from a different build context — its snapshot is
      // not the base we would bake. Ignore it rather than boot a stale base.
      log(
        `prepared: the control box's ${provider} bake is from a different build context — ignoring it and baking locally`,
      );
      return { adopted: false, mismatch: { stored, current: nativeFingerprint } };
    }
    const checked = target.baseExists
      ? await checkRecordAtProvider(record, target.baseExists)
      : { baseGone: false, record, goneVariants: [] };
    if (checked.baseGone) {
      log(
        `prepared: the control box's ${provider} record names a base that no longer exists at the provider — not adopting it; baking instead`,
      );
      return { adopted: false, gone: true };
    }
    for (const v of checked.goneVariants) {
      log(
        `prepared: the ${provider} ${v} snapshot in that record is gone at the provider; left out`,
      );
    }
    writePreparedStateRaw(provider, checked.record);
    log(
      `prepared: adopted the control box's ${provider} base (build context matches — no re-bake needed)`,
    );
    return { adopted: true, record: checked.record };
  } catch {
    // Offline / unparseable / unreachable: fall through to a normal bake.
    return { adopted: false };
  }
}

/**
 * A shared record as the provider sees it: whether its base is gone (then the
 * record must not be adopted), and the record without the agent variants whose
 * snapshot is gone (adopting those would make a create of that agent set boot
 * a missing snapshot, and a plain prepare would not notice). "Cannot tell"
 * (undefined) keeps an entry: only a definite "gone" removes one.
 */
export async function checkRecordAtProvider<R extends object>(
  record: R,
  exists: (record: unknown, variant?: string) => Promise<boolean | undefined>,
): Promise<{ baseGone: boolean; record: R; goneVariants: string[] }> {
  const ask = (v: string): Promise<boolean | undefined> => exists(record, v).catch(() => undefined);
  if ((await ask('')) === false) return { baseGone: true, record, goneVariants: [] };
  const variants = (record as { variants?: Record<string, unknown> }).variants;
  const goneVariants: string[] = [];
  for (const key of Object.keys(variants ?? {})) {
    if (key !== '' && (await ask(key)) === false) goneVariants.push(key);
  }
  if (goneVariants.length === 0) return { baseGone: false, record, goneVariants };
  const kept = Object.fromEntries(
    Object.entries(variants ?? {}).filter(([k]) => !goneVariants.includes(k)),
  );
  return { baseGone: false, record: { ...record, variants: kept }, goneVariants };
}
