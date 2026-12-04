// Whether a bake may delete the snapshot its record says it supersedes.
//
// A prepared-state record travels between machines: bake sharing puts it in
// the control box's custody, `adoptPreparedBases` pulls it onto a PC, and a
// copied `~/.agentbox` carries it too. So "the snapshot my record names" can be
// one another hub still boots from, in the same provider project. A bake on
// one hub once deleted the base the control box had pinned, and every create
// there failed until it was baked again.
//
// The rule: delete only a snapshot this machine baked. The record names its
// baker (`bakedBy`, else `skillsHost`, the machine id older records already
// carry); a record from another machine, or one that names nobody, is kept.
import { createHash } from 'node:crypto';
import { tryGetMachineId } from '@agentbox/config';

/** The fields of a prepared-state entry that name the machine that baked it. */
export interface BakedByFields {
  bakedBy?: string;
  skillsHost?: string;
}

export type ReapDecision =
  | { reap: true }
  | { reap: false; reason: 'baked-elsewhere' | 'baker-unknown' | 'no-machine-id'; baker?: string };

/** May a bake on machine `me` delete the snapshot `entry` describes? Pure. */
export function mayReapSuperseded(
  entry: BakedByFields | undefined,
  /** This machine's id; `null` when it has none. */
  me: string | null = tryGetMachineId() ?? null,
): ReapDecision {
  if (!me) return { reap: false, reason: 'no-machine-id' };
  const baker = entry?.bakedBy ?? entry?.skillsHost;
  if (!baker) return { reap: false, reason: 'baker-unknown' };
  return baker === me ? { reap: true } : { reap: false, reason: 'baked-elsewhere', baker };
}

/** The stamp a bake writes on the record entry it creates. */
export function bakedByStamp(me: string | null = tryGetMachineId() ?? null): { bakedBy?: string } {
  return me ? { bakedBy: me } : {};
}

/**
 * A provider label value naming the baker without exposing the machine id
 * (labels are visible to everyone with project access): 16 hex characters.
 */
export function bakerLabel(machineId: string): string {
  return createHash('sha256').update(machineId).digest('hex').slice(0, 16);
}

/** The line a bake logs when it leaves a superseded snapshot in place. */
export function keptSupersededLine(provider: string, id: string, d: ReapDecision): string {
  if (d.reap) return '';
  const why =
    d.reason === 'baked-elsewhere'
      ? 'another machine baked it, and may still boot from it'
      : d.reason === 'baker-unknown'
        ? 'its record does not say which machine baked it'
        : 'this machine has no id to compare with';
  return `kept the superseded ${provider} snapshot ${id}: ${why}. Delete it by hand once no hub uses it.`;
}
