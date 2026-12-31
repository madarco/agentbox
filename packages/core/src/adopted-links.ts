import type { BoxRecord } from './box-record.js';
import { NOVNC_PORT } from './vnc.js';

/** What the owning hub reports about a box that this machine resolves links for. */
export interface AdoptedLinkFacts {
  /** The owning hub's `vncEnabled` for the box. */
  vncEnabled?: boolean;
  /** The VNC password, when the caller learned it (from the owning hub's viewer URL). */
  vncPassword?: string;
  /**
   * The box hosts a daemon that refuses proxied requests (`skipWebProxyAlias`):
   * its web URL stays the bare forward, as at create.
   */
  rejectsProxyHeaders?: boolean;
  /**
   * Portless aliases other boxes on this machine already hold. Box names are
   * unique per hub only, and re-aliasing a held name would take the route away
   * from the box that has it, so a clash gets `<name>-<id>` instead.
   */
  takenAliases?: ReadonlySet<string>;
}

/** The aliases every OTHER record holds, for {@link AdoptedLinkFacts.takenAliases}. */
export function aliasesHeldByOthers(
  boxes: readonly Pick<BoxRecord, 'id' | 'portlessAlias' | 'portlessVncAlias'>[],
  id: string,
): Set<string> {
  const taken = new Set<string>();
  for (const b of boxes) {
    if (b.id === id) continue;
    if (b.portlessAlias) taken.add(b.portlessAlias);
    if (b.portlessVncAlias) taken.add(b.portlessVncAlias);
  }
  return taken;
}

function freeAlias(base: string, id: string, taken: ReadonlySet<string> | undefined): string {
  return taken?.has(base) ? `${base}-${id}` : base;
}

/**
 * The link fields an adopted SSH-forward box needs on THIS machine, merged over
 * the record: the Portless aliases a create registers (`<name>` for web,
 * `vnc-<name>` for the desktop) and the VNC facts. The aliases are only names;
 * `routedPortlessUrl` points them at whatever forward is current when a URL is
 * resolved. Existing aliases win, so a refresh never renames a route. A
 * `vncEnabled` the owning hub states wins either way, false included, except
 * over a VNC password: only a box with a screen has one, while an older
 * control box answers false for every box another machine created.
 *
 * Returns the same object when nothing changes, so a caller can skip the write.
 */
export function withAdoptedLinkFields(box: BoxRecord, facts: AdoptedLinkFacts): BoxRecord {
  const next: BoxRecord = { ...box };
  let changed = false;
  if (next.portlessAlias === undefined && facts.rejectsProxyHeaders !== true) {
    next.portlessAlias = freeAlias(box.name, box.id, facts.takenAliases);
    changed = true;
  }
  const hasScreen = facts.vncEnabled === true || Boolean(facts.vncPassword ?? next.vncPassword);
  if (hasScreen) {
    if (next.vncEnabled !== true) {
      next.vncEnabled = true;
      changed = true;
    }
    if (next.vncContainerPort === undefined) {
      next.vncContainerPort = NOVNC_PORT;
      changed = true;
    }
    if (next.portlessVncAlias === undefined) {
      next.portlessVncAlias = freeAlias(`vnc-${box.name}`, box.id, facts.takenAliases);
      changed = true;
    }
  }
  if (facts.vncEnabled === false && !hasScreen && next.vncEnabled === true) {
    next.vncEnabled = false;
    changed = true;
  }
  if (facts.vncPassword && next.vncPassword !== facts.vncPassword) {
    next.vncPassword = facts.vncPassword;
    changed = true;
  }
  return changed ? next : box;
}
