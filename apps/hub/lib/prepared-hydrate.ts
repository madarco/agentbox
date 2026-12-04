import { FsCustodyStore } from '@agentbox/relay/control-plane';
import { readPreparedStateRaw, writePreparedStateRaw } from '@agentbox/sandbox-core';
import { checkRecordAtProvider } from '@agentbox/sandbox-cloud';

/**
 * Adopt a shared bake record from custody into this machine's prepared-state,
 * so a create can boot from it — and so the settings/freshness UI reflects it.
 *
 * The providers' "is it baked?" gates (`ensureE2bBaseTemplate` and friends) are
 * synchronous and read only local prepared-state, so a control box whose custody
 * holds a perfectly good record still looks unbaked: every create failed with
 * "run `agentbox prepare` first", and `/settings` shows "needs baking".
 * `hub deploy` seeds those records precisely so a fresh control box
 * need not re-bake — hydrating here is what makes that seeding mean anything.
 *
 * Same fingerprint-match-wins policy as `pullPreparedFromCustody` (see
 * sandbox-cloud/prepared-sync.ts); this reads the store directly because the hub
 * IS the custody host. Best-effort and side-effect-only-on-match: a record that
 * doesn't match is left alone (the base stays "unprepared" rather than falsely
 * "fresh").
 */
export async function hydratePreparedFromCustody(
  custody: FsCustodyStore,
  providerName: string,
  provider: { baseFingerprint?: () => Promise<string | undefined> },
  log: (l: string) => void,
  /** The provider module's `preparedBaseExists`, asked with the hub's own credentials. */
  baseExists?: (record: unknown, variant?: string) => Promise<boolean | undefined>,
): Promise<void> {
  if (providerName === 'docker') return; // local image, not a shareable snapshot
  try {
    const local = readPreparedStateRaw(providerName) as { base?: unknown } | null;
    if (local?.base) return;
    const found = await custody.get(`prepared/${providerName}.json`).catch(() => null);
    if (!found) return;
    const record = JSON.parse(found.data.toString('utf8')) as {
      base?: { contextSha256?: string };
    };
    const stored = record.base?.contextSha256;
    if (!stored) return;
    // One hash to compare: the AGENTLESS base folds no agent setting, so the PC
    // and the control box compute the same fingerprint for the same build
    // context. This used to have to try both Claude install modes, because the
    // base forked on one and the PC's `box.claudeInstall` never travelled to a
    // control box — which rejected every npm-baked record and failed every
    // create with "run `agentbox prepare` first" on an identical context.
    const nativeFingerprint = await provider.baseFingerprint?.();
    if (!nativeFingerprint) return;
    if (stored !== nativeFingerprint) {
      log(
        `prepared: the shared ${providerName} bake is from a different build context — ignoring it`,
      );
      return;
    }
    // A record naming a base the provider no longer has would make every
    // create fail on a missing snapshot: leave it, so the base reads unbaked.
    const checked = baseExists
      ? await checkRecordAtProvider(record, baseExists)
      : { baseGone: false, record, goneVariants: [] as string[] };
    if (checked.baseGone) {
      log(
        `prepared: the shared ${providerName} record names a base that no longer exists at the provider — not adopting it; bake one with \`agentbox prepare --provider ${providerName}\``,
      );
      return;
    }
    for (const v of checked.goneVariants) {
      log(`prepared: the shared ${providerName} ${v} snapshot is gone at the provider; left out`);
    }
    writePreparedStateRaw(providerName, checked.record);
    log(`prepared: adopted the shared ${providerName} base from custody (no bake needed)`);
  } catch {
    // Best-effort: fall through to the provider's own "run prepare first" error.
  }
}
