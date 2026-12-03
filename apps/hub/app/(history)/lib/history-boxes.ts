// The boxes behind history frames: whose a box is (the person its sessions are
// stamped with) and whether a caller's organization holds it (a frame naming
// another organization's box, or one this hub never knew, is refused). Built in
// server.ts over this hub's box records, the relay store and the activity
// ledger; the routes reach it through `globalThis.__AGENTBOX_HUB_BOX_OWNERS`.
import { DEFAULT_ORGANIZATION_ID, type TenantScope } from '@agentbox/core';

export interface HistoryBoxSources {
  /** This machine's box records (`state.json`). */
  records(): Promise<ReadonlyArray<{ id: string; ownerUserId?: string; tenant?: TenantScope }>>;
  /** The relay store's registration of `boxId` in `organizationId`, any organization when null. */
  registration(
    boxId: string,
    organizationId: string | null,
  ): Promise<{ ownerUserId?: string } | undefined>;
  /** The activity ledger saw `boxId` in `organizationId` (a destroyed box still shipping its tail). */
  inLedger?(boxId: string, organizationId: string): Promise<boolean>;
}

export interface HistoryBoxes {
  /** The box's owner; null for a box this hub knows with no owner; undefined for one it does not know. */
  ownerOf(boxId: string): Promise<string | null | undefined>;
  inOrganization(boxId: string, organizationId: string): Promise<boolean>;
}

export function historyBoxes(src: HistoryBoxSources): HistoryBoxes {
  const record = async (boxId: string) => (await src.records()).find((b) => b.id === boxId);
  return {
    async ownerOf(boxId) {
      // The record is the hub's own copy, the one a reassign changes first.
      const rec = await record(boxId);
      if (rec) return rec.ownerUserId ?? null;
      const reg = await src.registration(boxId, null);
      return reg ? (reg.ownerUserId ?? null) : undefined;
    },
    async inOrganization(boxId, organizationId) {
      const rec = await record(boxId);
      if (rec) return (rec.tenant?.organizationId ?? DEFAULT_ORGANIZATION_ID) === organizationId;
      if (await src.registration(boxId, organizationId)) return true;
      return (await src.inLedger?.(boxId, organizationId)) ?? false;
    },
  };
}
