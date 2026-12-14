// Whether each provider's baked base is current (`GET /providers?freshness=1`).
import { FsCustodyStore } from '@agentbox/relay';
import {
  baseFreshnessFromFingerprints,
  currentCloudBaseFingerprint,
  type BaseStatus,
  withSkillsFreshness,
} from '@agentbox/sandbox-cloud';
import { diffFileManifests, readPreparedStateRaw, type FileManifest } from '@agentbox/sandbox-core';
import type { BakeDiff, ProviderOption } from '../../../lib/boxes/types';
import { hydratePreparedFromCustody } from '../../../lib/prepared-hydrate';
import { loadProviderModuleByName } from '../../../lib/provider-importers';

// ── base-image freshness (opt-in; kept OFF the getData() hot path) ──
// Computing a provider's live fingerprint loads its module and hashes the
// runtime build context (~15 small files) — cheap but not free, and pointless
// on every poll. We memoize the LIVE fingerprint per provider with a short TTL,
// so the frequently-read `GET /api/v1/providers` stays fast and only the explicit
// `?freshness=1` request pays the cost. The cache is keyed by the STORED
// fingerprint (a cheap single-file read done every call): a completed bake
// rewrites `<provider>-prepared.json` → the stored fingerprint changes → the
// entry misses and recomputes, so a fresh bake is reflected immediately (no
// stale window from a TTL that outlives the bake — Bugbot #151).
const FRESHNESS_TTL_MS = 60_000;
const freshnessCache = new Map<string, { at: number; stored: string; live: string | undefined }>();

/**
 * Live base-image/snapshot freshness for one provider, over the hub's own
 * provider loader — the one place this now runs (the CLI reads it back from
 * `GET /api/v1/providers?freshness=1`). Docker gets a real check too (unlike the
 * CLI, which lets `ensureImage` self-heal silently): the tray/web create
 * flows use `unprepared`/`stale` to announce the upcoming bake instead of
 * hiding a multi-minute build inside the create job. Any failure to compute
 * the live fingerprint degrades to 'unknown' (never a false 'stale').
 */
async function providerBaseFreshness(id: string): Promise<BaseStatus> {
  if (id === 'docker') {
    // Bypasses the cloud-fingerprint freshnessCache: the check is one
    // `docker image inspect` plus hashing the staged context files, and
    // freshness is only computed on the opt-in `?freshness=1` path.
    try {
      const { evaluateDockerBaseFreshness } = await import('@agentbox/sandbox-docker');
      return await evaluateDockerBaseFreshness();
    } catch {
      return { state: 'unknown' };
    }
  }
  // On a control box the bake record lives in custody, not local prepared-state
  // (which is empty until a create hydrates it). Adopt it here too — same
  // fingerprint-match-wins policy as the create path — so `/settings` reflects
  // shared bakes instead of showing every provider as "needs baking". No-op on a
  // local hub (local prepared-state already set) or when custody has no match.
  try {
    const mod = await loadProviderModuleByName(id);
    await hydratePreparedFromCustody(
      new FsCustodyStore(),
      id,
      mod.provider,
      () => {},
      mod.preparedBaseExists,
    );
  } catch {
    // best-effort: fall through to whatever local prepared-state holds
  }
  const stored = currentCloudBaseFingerprint(id);
  const cached = freshnessCache.get(id);
  // Reuse the memoized LIVE fingerprint only while both the stored fingerprint
  // and the TTL still hold — a re-bake changes `stored` and invalidates it.
  let live: string | undefined;
  if (cached && cached.stored === (stored ?? '') && Date.now() - cached.at < FRESHNESS_TTL_MS) {
    live = cached.live;
  } else {
    try {
      const mod = await loadProviderModuleByName(id);
      live = await mod.currentBaseFingerprintLive?.();
    } catch {
      live = undefined;
    }
    freshnessCache.set(id, { at: Date.now(), stored: stored ?? '', live });
  }
  return withSkillsFreshness(id, baseFreshnessFromFingerprints(stored, live));
}

/**
 * Enrich the provider list with base-image freshness (`baseStatus`/
 * `baseStaleReason`). No config read: the AGENTLESS base folds no agent
 * setting, so its freshness is the same question on every machine.
 */
export async function listProvidersWithFreshness(
  base: ProviderOption[],
): Promise<ProviderOption[]> {
  return Promise.all(
    base.map(async (p) => {
      // Plugins are probed too, not just built-ins: a plugin that implements
      // `currentBaseFingerprintLive` gets the same staleness nagging, and one
      // that doesn't degrades to 'unknown' inside providerBaseFreshness rather
      // than being skipped here. (docker is probed despite needing no bake — the
      // create flows use `unprepared`/`stale` to ANNOUNCE the upcoming build
      // instead of hiding it inside the create job.)
      //
      // A control-box row already carries THAT machine's freshness, computed
      // against ITS build context. Recomputing it here would answer a question
      // about the wrong host — the "adopted-then-nagged" bug, one level up.
      if (p.origin === 'hub') return p;
      const fresh = await providerBaseFreshness(p.id);
      return {
        ...p,
        hasCredentials: await refineCredStatus(p),
        baseStatus: fresh.state,
        baseStaleReason: fresh.state === 'stale' ? fresh.reason : undefined,
        // Only stale rows pay for the diff: it re-hashes the whole build context,
        // and for every other state there is nothing to explain.
        bakeDiff: fresh.state === 'stale' ? await providerBakeDiff(p.id) : undefined,
      };
    }),
  );
}

/**
 * Ask the provider itself whether it has credentials, for providers whose
 * descriptor names no `secrets.env` keys.
 *
 * The sync `listProviders` path can only check key NAMES, and answers "yes" when
 * a provider declares none — the non-blocking default. But a plugin may hold its
 * credentials somewhere we can't see (a CLI keychain, an OAuth cache) and still
 * know whether it is authenticated; `readCredStatus()` is how it says so. Only
 * this async path can ask, since it means loading the module.
 *
 * Best-effort: any failure keeps the row's existing answer rather than reporting
 * a provider as unconfigured because its probe threw.
 */
async function refineCredStatus(p: ProviderOption): Promise<boolean | undefined> {
  if ((p.credentials?.envKeys.length ?? 0) > 0) return p.hasCredentials;
  try {
    const mod = await loadProviderModuleByName(p.id);
    if (!mod.readCredStatus) return p.hasCredentials;
    return (await mod.readCredStatus()).configured;
  } catch {
    return p.hasCredentials;
  }
}

/**
 * Why a provider's base is stale, file by file.
 *
 * Compares the per-file manifest recorded at bake time against the current one.
 * A base baked before manifests existed has no stored manifest, and the honest
 * answer is to say so — inventing a diff from mtimes or from the aggregate hash
 * would be a guess dressed as a fact.
 */
async function providerBakeDiff(id: string): Promise<BakeDiff | undefined> {
  try {
    const raw = readPreparedStateRaw(id) as { base?: { files?: FileManifest } } | null;
    const stored = raw?.base?.files;
    if (!stored || Object.keys(stored).length === 0) return { hasManifest: false };
    const mod = await loadProviderModuleByName(id);
    const current = await mod.currentBaseFileHashes?.();
    // A manifest IS recorded here — the live side just couldn't be hashed (a dev
    // tree with no staged runtime). Reporting `hasManifest: false` would tell the
    // user to re-bake to enable a diff they already have, when the real problem
    // is resolving the current assets.
    if (!current) return { hasManifest: true, liveUnavailable: true };
    return { hasManifest: true, ...diffFileManifests(stored, current) };
  } catch {
    // Best-effort: the row still renders its stale verdict without the detail.
    return undefined;
  }
}
