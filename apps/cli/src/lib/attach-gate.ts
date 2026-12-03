// Asks the hub whether this person may open a terminal on a box before
// `attach`, `shell` or `open` does. Only the box's owner attaches; anyone else
// reassigns it first (`agentbox assign`). Members share the hub's keys, so this
// keeps two people out of one session, it is not a security boundary: a hub
// that does not answer (too old, unreachable, no record of the box) lets the
// attach go ahead as before.
import { log } from '@clack/prompts';
import type { BoxRecord } from '@agentbox/core';
import { HubApiError } from '../control-plane/hub-api-client.js';
import {
  boxOwningHubIsLocal,
  withHubClientQuiet,
  type HubOwned,
} from '../control-plane/with-hub.js';

export type AttachVerdict = { ok: true } | { ok: false; code: string; message: string };

/** The hub's answer for `box`; `ok: true` whenever it gave none. */
export async function attachVerdict(
  box: Pick<BoxRecord, 'id' | 'cloud'> & HubOwned,
): Promise<AttachVerdict> {
  // The hub that owns the box, as every lifecycle op routes (`withOwningHub`).
  const res = await withHubClientQuiet(
    { preferLocal: boxOwningHubIsLocal(box) },
    async (client) => {
      try {
        await client.attachCheck(box.id);
        return { ok: true } as const;
      } catch (err) {
        if (
          err instanceof HubApiError &&
          (err.code === 'not_box_owner' || err.code === 'reassigning')
        ) {
          return { ok: false, code: err.code, message: err.message } as const;
        }
        return { ok: true } as const;
      }
    },
  );
  return res.ok ? res.value : { ok: true };
}

/** Stop the command when the hub says this person may not attach to `box`. */
export async function assertMayAttach(
  box: Pick<BoxRecord, 'id' | 'cloud'> & HubOwned,
): Promise<void> {
  const verdict = await attachVerdict(box);
  if (verdict.ok) return;
  log.error(verdict.message);
  process.exit(1);
}
