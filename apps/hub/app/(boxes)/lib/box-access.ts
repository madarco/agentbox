// Reaching a box: its record (reconstructed from a Store registration when this
// hub has none), its provider, and what is reaped when it is gone.
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type BoxRecord, type Provider, ALL_ORGANIZATIONS, explicitTenant } from '@agentbox/core';
import {
  registrationToBoxRecord,
  type CustodyStore,
  type RelayServerHandle,
  tenantOfBox,
} from '@agentbox/relay';
import { boxSshDirForProvider, readState, recordBox } from '@agentbox/sandbox-core';
import { generateRelayToken } from '@agentbox/sandbox-docker';
import { loadProviderModuleByName } from '../../../lib/provider-importers';

export async function providerForBox(box: BoxRecord): Promise<Provider> {
  const name = box.provider ?? 'docker';
  const mod = await loadProviderModuleByName(name);
  if (mod.ensureCredentials) await mod.ensureCredentials();
  return mod.provider;
}

/** Reverse-adoption seam: reconstruct + persist a local record from a Store registration. */
export type HydrateFn = (id: string) => Promise<BoxRecord | null>;

/**
 * Materialize a box's per-box SSH key from the control box's local custody into
 * the on-disk ssh dir the provider exec/git path reads. Best-effort: SDK
 * providers (e2b/vercel/daytona) mint no keypair (`boxSshDirForProvider` → null),
 * and a PC-created VPS box whose PC never pushed its key simply has none in
 * custody — lifecycle + destroy still work (cloud API), only git/exec over SSH
 * needs it.
 */
async function materializeBoxSshFromCustody(
  custody: CustodyStore | null | undefined,
  provider: string,
  sandboxId: string,
): Promise<void> {
  if (!custody) return;
  const dir = boxSshDirForProvider(provider, sandboxId);
  if (!dir) return;
  const entries = await custody.list(`boxes/${sandboxId}/ssh`).catch(() => []);
  if (entries.length === 0) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const e of entries) {
    const found = await custody.get(e.path).catch(() => null);
    if (!found) continue;
    const out = path.join(dir, path.basename(e.path));
    await writeFile(out, found.data, { mode: 0o600 });
    await chmod(out, 0o600);
  }
}

/**
 * Reverse-adopt a box the control box holds only as a Store registration (created
 * on a PC / another host, never locally): rebuild a drivable `BoxRecord` via the
 * shared `registrationToBoxRecord` (the same core the CLI's `hub adopt` calls),
 * pull its SSH key from local custody, and persist it to `state.json`. Returns
 * null when
 * there is no registration or the provider can't be resolved (unknown kind /
 * missing creds), so the caller reports "not found" or falls back to a state-only
 * reap exactly as before. Idempotent: once recorded, a second call finds it in
 * local state and never reaches here.
 */
export async function hydrateRegisteredBox(
  handle: RelayServerHandle,
  id: string,
): Promise<BoxRecord | null> {
  const reg = await handle.store.getBox(id, ALL_ORGANIZATIONS).catch(() => undefined);
  if (!reg) return null;
  const tenant = explicitTenant(await tenantOfBox(handle.store, id));
  const record: BoxRecord = {
    ...registrationToBoxRecord(reg, {
      // The control box IS the control plane; persist its own public URL so the
      // record's topology matches a worker-created box's.
      controlPlaneUrl: process.env.AGENTBOX_HUB_PUBLIC_URL ?? '',
      freshToken: generateRelayToken,
    }),
    ...(tenant ? { tenant } : {}),
  };
  // Only adopt a box we can actually drive: resolving the provider loads its
  // module + credentials, so a missing-cred / unknown-provider box returns null
  // rather than leaving behind a local record we can't act on.
  try {
    await providerForBox(record);
  } catch {
    return null;
  }
  await materializeBoxSshFromCustody(
    handle.custody,
    record.provider ?? 'docker',
    reg.sandboxId ?? id,
  ).catch(() => {});
  await recordBox(record);
  return record;
}

/**
 * Reap a box's control-box Store state — registration, status snapshot, and
 * SSH-key custody subtree. Idempotent; returns whether a registration existed.
 * Used both after a real destroy (clear the now-dead registration) and as the
 * fallback when the cloud resource can't be driven (state cleanup only).
 */
export async function reapStoreState(handle: RelayServerHandle, id: string): Promise<boolean> {
  const reg = await handle.store.getBox(id, ALL_ORGANIZATIONS).catch(() => undefined);
  const existed = await handle.store.forgetBox(id, ALL_ORGANIZATIONS).catch(() => false);
  await handle.store.deleteStatus(id, ALL_ORGANIZATIONS).catch(() => {});
  if (handle.custody) {
    const key = reg?.sandboxId ?? id;
    const entries = await handle.custody.list(`boxes/${key}`).catch(() => []);
    for (const e of entries) await handle.custody.delete(e.path).catch(() => false);
  }
  return existed || reg !== undefined;
}

/**
 * Resolve a box id to its local `BoxRecord`, falling back to reverse-adoption:
 * a box the control box knows only from its Store registration (created on a PC
 * / another host) has no local `state.json` record, so `readState()` misses it.
 * `hydrate` reconstructs + persists that record on demand (see
 * `hydrateRegisteredBox`), after which every provider-driven path (lifecycle,
 * git, real destroy) finds it in state and Just Works.
 */
export async function findOrHydrateBox(id: string, hydrate?: HydrateFn): Promise<BoxRecord | null> {
  const { boxes } = await readState();
  const local = boxes.find((b) => b.id === id);
  if (local) return local;
  return hydrate ? await hydrate(id) : null;
}

export const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Resolve a box id to its record + provider, or null when the box is gone. */
export async function resolveBoxProvider(
  id: string,
  hydrate?: HydrateFn,
): Promise<{ box: BoxRecord; provider: Provider } | null> {
  const box = await findOrHydrateBox(id, hydrate);
  if (!box) return null;
  return { box, provider: await providerForBox(box) };
}

/**
 * Ensure a box is running before a checkpoint capture (docker commit / cloud
 * snapshot both need the box up). Uses the provider interface uniformly so docker
 * and cloud share one path — the same probe/resume/start the CLI did inline.
 */
/** Tell the hub a paused box was resumed (its MCP sync). Never throws, never waits. */
export function boxResumed(box: BoxRecord): void {
  try {
    globalThis.__AGENTBOX_HUB_BOX_RESUMED?.(box.id);
  } catch (err) {
    console.warn(`[hub] ${box.name}: after-resume hook failed: ${errMsg(err)}`);
  }
}

export async function ensureBoxRunning(provider: Provider, box: BoxRecord): Promise<void> {
  const state = await provider.probeState(box);
  if (state === 'paused') {
    await provider.resume(box);
    boxResumed(box);
  } else if (state === 'stopped') await provider.start(box);
  else if (state === 'missing')
    throw new Error(`box ${box.name} sandbox is missing; was it destroyed?`);
}

/** What every box backend slice is built from. */
export interface BoxBackendDeps {
  handle: RelayServerHandle;
  hydrate: HydrateFn;
}
