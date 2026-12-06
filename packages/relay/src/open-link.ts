/**
 * "Open this link where the human actually is."
 *
 * A box that opens a URL (`agentbox-ctl open`, or anything through the box's
 * `$BROWSER`/`xdg-open` shim — an OAuth flow, `gh`, a dev-server preview) asks
 * the relay to mirror it on the host. Executing that in the relay process is
 * only right when the relay IS the human's machine: on a control box it opens a
 * browser on the VPS and the human sees nothing.
 *
 * So the relay decides *whether* the link may open (safe subset +
 * {@link browserOpenBudget}, server-side so every surface shares one policy) and
 * then hands it to whichever surface is attached, as an `open-link` prompt. The
 * claim is `PendingPrompts.resolve` — first caller wins, losers get 404 — which
 * is why every client claims BEFORE it opens. `openedByClient` on the answer is
 * how the winner tells the relay not to open it a second time.
 *
 * Shared by the docker (`server.ts`) and cloud (`host-actions.ts`) mirror paths
 * for the same reason `safe-transfer.ts` is: the policy must not drift between
 * the two transports.
 */

import { randomUUID } from 'node:crypto';
import { openOnHost } from '@agentbox/sandbox-core';
import { browserOpenBudget, type BrowserOpenBudget } from './browser-open-budget.js';
import { detectLoopbackCallback } from './link-callback.js';
import { openCallbackForward, type BoxPortDial, type CallbackForward } from './link-forward.js';
import type { PendingPrompts, PromptSubscribers } from './prompts.js';
import type { OpenLinkCallback, OpenLinkTarget, PromptAskEvent } from './types.js';

/** `box.openLinksIn`: where a box's link opens when nobody picks. */
export type OpenLinksIn = 'host' | 'box' | 'ask';

/**
 * What the relay needs from whoever owns the box's provider (the hub) to offer
 * "open in the box" and to carry a login callback back into it. The relay
 * package holds no provider; the hub injects this. Every method is best effort:
 * a throw reads as "can't".
 */
export interface BoxLinkOps {
  /** `box.openLinksIn`, read at offer time so a config change applies at once. */
  preference(boxId: string): Promise<OpenLinksIn>;
  /** The box has a desktop a browser can open on, and it is up. */
  hasDisplay(boxId: string): Promise<boolean>;
  /** Launch the box's own desktop browser on `url`. */
  openInBox(boxId: string, url: string): Promise<void>;
  /**
   * A dialer for `127.0.0.1:<port>` INSIDE the box, or null when this
   * provider cannot carry a raw stream there.
   */
  portDial(boxId: string, port: number): Promise<BoxPortDial | null>;
}

/** How long an unclaimed open-link offer stays in the mailbox. */
export const OPEN_LINK_TTL_MS = 90_000;

export interface OpenLinkDeps {
  prompts: PendingPrompts;
  subscribers: PromptSubscribers;
  boxId: string;
  /** Box name for the card text; falls back to the id. */
  boxName?: string;
  /** `box.autoApproveSafeHostActions !== false` — the safe-subset gate. */
  autoApproveSafe: boolean;
  /**
   * True when this relay is a control box: it is not the human's machine, so it
   * must never open a link itself, however the offer ends.
   */
  controlPlane?: boolean;
  ttlMs?: number;
  /** Test seam; defaults to the process-wide budget both transports share. */
  budget?: BrowserOpenBudget;
  /** Test seam; defaults to a detached spawn of the host's URL handler. */
  openHost?: (url: string) => void;
  /** Absent: no box target and no callback forward (the pre-choice behavior). */
  links?: BoxLinkOps;
  /** Test seam; defaults to {@link openCallbackForward}. */
  openForward?: typeof openCallbackForward;
  log?: (msg: string) => void;
}

/** What {@link offerBrowserOpen} did, for logs and tests. */
export type OpenLinkOutcome =
  /** Duplicate link inside the dedupe window — nothing happened. */
  | 'dropped'
  /** No surface attached and this relay is the human's machine: opened here. */
  | 'opened-locally'
  /** A client claimed it and opened it on its own machine. */
  | 'opened-by-client'
  /** Claimed with a plain `y` (a client that can't open) — opened here. */
  | 'opened-after-answer'
  /** Opened in the box's own desktop browser (by preference or by pick). */
  | 'opened-in-box'
  /** Denied, dismissed, or expired unclaimed. */
  | 'unclaimed';

/**
 * The card's question. A login says whether opening it here can finish: every
 * surface shows `message`, including ones that predate `callback`.
 */
export function linkMessage(
  box: string,
  callback: OpenLinkCallback | undefined,
  canBox: boolean,
): string {
  if (!callback) return `Open link from box ${box}?`;
  const port = `localhost:${String(callback.port)}`;
  if (callback.forwarded) return `Sign-in link from box ${box} (callback ${port} forwarded here)`;
  const why =
    callback.reason === 'port-in-use'
      ? `${port} is busy here`
      : callback.reason === 'remote-hub'
        ? 'the hub is not on this machine'
        : `${port} cannot be forwarded from this box`;
  return canBox
    ? `Sign-in link from box ${box}: open it in the box (${why})`
    : `Sign-in link from box ${box}: its callback will not reach the box (${why})`;
}

async function safely<T>(p: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await p();
  } catch {
    return fallback;
  }
}

/**
 * Offer `url` to the box's attached surfaces, and open it here when this relay
 * is the right machine and nobody else will. Resolves once the offer is settled;
 * the docker path fires it without awaiting (the box already got its 200).
 */
export async function offerBrowserOpen(deps: OpenLinkDeps, url: string): Promise<OpenLinkOutcome> {
  const budget = deps.budget ?? browserOpenBudget;
  const open = deps.openHost ?? openOnHost;
  const decision = budget.decide(deps.boxId, url, deps.autoApproveSafe);
  if (decision.action === 'drop') return 'dropped';
  // Charge an approved link against the budget HERE, not when it finally
  // opens. The box's `/rpc` is answered before the offer is even made, so a
  // looping agent fires the next `browser.open` while this one is still parked
  // — waiting for the claim to record would let every link in the loop see an
  // empty window, clear the burst limit, and be claimed together. That is the
  // tab-spray the budget exists to stop.
  if (decision.action === 'open') budget.record(deps.boxId, url);

  const links = deps.links;
  // No awaits without `links`: an offer must park synchronously on that path,
  // which the surfaces' backlog replay (and the tests) rely on.
  const preference: OpenLinksIn = links
    ? await safely(() => links.preference(deps.boxId), 'host')
    : 'host';
  const canBox = links ? await safely(() => links.hasDisplay(deps.boxId), false) : false;
  // `ask` and `box` mean nothing for a box with no desktop: the human's machine
  // is the only place the link can go, exactly as before the choice existed.
  const preferred: OpenLinkTarget = canBox && preference === 'box' ? 'box' : 'host';
  const mustAsk = canBox && preference === 'ask';

  const openBox = async (): Promise<boolean> => {
    if (!links) return false;
    try {
      await links.openInBox(deps.boxId, url);
      return true;
    } catch (err) {
      deps.log?.(
        `browser.open: could not open in box ${deps.boxName ?? deps.boxId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  };

  // Approved and set to open in the box: do it, whoever is attached. The box's
  // own browser reaches its loopback directly, so a login callback needs no
  // forward.
  if (decision.action === 'open' && preferred === 'box' && !mustAsk) {
    if (await openBox()) {
      deps.prompts.noteAutoApprove(
        deps.boxId,
        {
          kind: 'open-link',
          message: `Open link from box ${deps.boxName ?? deps.boxId} in the box`,
          url,
          context: { command: 'browser.open', argv: [url] },
        },
        decision.reason,
      );
      return 'opened-in-box';
    }
  }

  // A login whose callback is the box's own loopback: carry it here BEFORE any
  // surface can open the link, so the redirect finds a listener however fast
  // the human signs in.
  const cb = detectLoopbackCallback(url);
  let forward: CallbackForward | undefined;
  let callback: OpenLinkCallback | undefined;
  if (cb) {
    callback = { port: cb.port, path: cb.path, forwarded: false };
    if (deps.controlPlane) callback.reason = 'remote-hub';
    else if (!links) callback.reason = 'unsupported';
    else {
      const dial = await safely(() => links.portDial(deps.boxId, cb.port), null);
      if (!dial) callback.reason = 'unsupported';
      else {
        const res = await (deps.openForward ?? openCallbackForward)({
          port: cb.port,
          path: cb.path,
          dial,
          ...(deps.log ? { log: deps.log } : {}),
        });
        if (res.ok) {
          forward = res.forward;
          callback.forwarded = true;
          deps.log?.(
            `browser.open: forwarding localhost:${String(cb.port)} into box ${deps.boxName ?? deps.boxId} for its login callback`,
          );
        } else {
          callback.reason = res.reason === 'port-in-use' ? 'port-in-use' : 'failed';
          deps.log?.(`browser.open: no callback forward: ${res.message}`);
        }
      }
    }
  }
  const dropForward = (): void => forward?.close();

  const promptEvent: Omit<PromptAskEvent, 'id'> = {
    kind: 'open-link',
    message: linkMessage(deps.boxName ?? deps.boxId, callback, canBox),
    detail: url,
    defaultAnswer: 'n',
    url,
    ...(decision.action === 'open' && !mustAsk ? { autoOpen: true } : {}),
    ...(canBox ? { targets: ['host', 'box'] as OpenLinkTarget[], preferredTarget: preferred } : {}),
    ...(callback ? { callback } : {}),
    context: { command: 'browser.open', argv: [url] },
  };

  // Approved, nobody streaming, and this relay is the human's own machine:
  // open it here and now. Skipping the offer keeps the laptop path instant and
  // is exactly what the relay did before surfaces could claim.
  //
  // A link that still needs a human is parked even with no stream attached —
  // the tray and the hub web UI read the approvals mailbox over REST, and
  // neither counts as a subscriber, so dropping it would hide the link from the
  // two surfaces most likely to be there when no terminal is.
  if (
    decision.action === 'open' &&
    !mustAsk &&
    !deps.controlPlane &&
    deps.subscribers.count(deps.boxId) === 0
  ) {
    deps.prompts.noteAutoApprove(deps.boxId, promptEvent, decision.reason);
    open(url);
    return 'opened-locally';
  }

  // `box.autoApproveHostActions` — the blanket opt-in — used to resolve this
  // confirm through `askPrompt`. Honour it here too (it audits itself), or an
  // unattended box that opted into everything would park an over-budget link
  // and drop it at the TTL instead of opening it.
  if (decision.action !== 'open' && deps.prompts.consumeAutoApprove(deps.boxId, promptEvent)) {
    budget.record(deps.boxId, url);
    if (preferred === 'box' && (await openBox())) {
      dropForward();
      return 'opened-in-box';
    }
    if (deps.controlPlane) {
      deps.log?.(`browser.open: auto-approved but nothing here can open it (control box): ${url}`);
      return 'unclaimed';
    }
    open(url);
    return 'opened-locally';
  }

  const ev: PromptAskEvent = { id: randomUUID(), ...promptEvent };
  const settled = deps.prompts.add(deps.boxId, ev);
  const timer = setTimeout(() => {
    if (deps.prompts.resolve(ev.id, 'n', true)) {
      deps.subscribers.broadcast(deps.boxId, 'prompt-resolved', { id: ev.id });
    }
  }, deps.ttlMs ?? OPEN_LINK_TTL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  deps.subscribers.broadcast(deps.boxId, 'prompt-ask', ev);

  const verdict = await settled;
  clearTimeout(timer);
  if (verdict.answer !== 'y' || verdict.cancelled) {
    dropForward();
    return 'unclaimed';
  }
  if (decision.action === 'open') {
    deps.prompts.noteAutoApprove(deps.boxId, promptEvent, decision.reason);
  } else {
    // Only the over-budget path is uncharged at this point: an approved link
    // was recorded before it was offered.
    budget.record(deps.boxId, url);
  }
  if (verdict.openIn === 'box') {
    // The box's browser reaches the callback on its own loopback.
    dropForward();
    if (canBox && (await openBox())) return 'opened-in-box';
    deps.log?.(`browser.open: asked to open in a box with no desktop: ${url}`);
    return 'unclaimed';
  }
  if (verdict.openedByClient) return 'opened-by-client';
  // A plain `y`: the answering surface either can't open URLs or predates
  // `open-link` and rendered a confirm. Open it here — unless "here" is a
  // control box, where that would just pop a tab nobody can see.
  if (deps.controlPlane) {
    deps.log?.(`browser.open: approved but no client opened it (control box): ${url}`);
    return 'unclaimed';
  }
  open(url);
  return 'opened-after-answer';
}
