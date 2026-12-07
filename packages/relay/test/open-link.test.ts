import { describe, expect, it } from 'vitest';
import { BrowserOpenBudget } from '../src/browser-open-budget.js';
import type { CallbackForward } from '@agentbox/sandbox-core';
import {
  offerBrowserOpen,
  type BoxLinkOps,
  type OpenLinkDeps,
  type OpenLinksIn,
} from '../src/open-link.js';
import { PendingPrompts, PromptSubscribers } from '../src/prompts.js';

/**
 * The whole point of the offer is WHERE a link opens. These pin the decision
 * table: a control box must never open one itself, an attached surface claims
 * it exactly once, and the laptop-with-nothing-attached path stays a direct
 * open (no round trip, no mailbox row).
 */
describe('offerBrowserOpen', () => {
  function harness(over: Partial<OpenLinkDeps> = {}) {
    const opened: string[] = [];
    const prompts = new PendingPrompts();
    const subscribers = new PromptSubscribers();
    const deps: OpenLinkDeps = {
      prompts,
      subscribers,
      boxId: 'box1',
      boxName: 'b1',
      autoApproveSafe: true,
      budget: new BrowserOpenBudget(),
      openHost: (u) => opened.push(u),
      ...over,
    };
    return { deps, prompts, subscribers, opened };
  }

  it('opens locally when nothing is attached and this relay is the human machine', async () => {
    const h = harness();
    await expect(offerBrowserOpen(h.deps, 'https://a.test')).resolves.toBe('opened-locally');
    expect(h.opened).toEqual(['https://a.test']);
    expect(h.prompts.size()).toBe(0);
  });

  it('never opens locally on a control box — it parks for the human machine', async () => {
    const h = harness({ controlPlane: true });
    const pending = offerBrowserOpen(h.deps, 'https://a.test');
    const parked = h.prompts.all()[0];
    expect(parked?.ev.kind).toBe('open-link');
    expect(parked?.ev.url).toBe('https://a.test');
    expect(parked?.ev.autoOpen).toBe(true);
    h.prompts.resolve(parked?.ev.id ?? '', 'y', false, true);
    await expect(pending).resolves.toBe('opened-by-client');
    expect(h.opened).toEqual([]);
  });

  it('a control box does not open even when the answer is a plain y', async () => {
    const h = harness({ controlPlane: true });
    const pending = offerBrowserOpen(h.deps, 'https://a.test');
    h.prompts.resolve(h.prompts.all()[0]?.ev.id ?? '', 'y');
    await expect(pending).resolves.toBe('unclaimed');
    expect(h.opened).toEqual([]);
  });

  it('offers to an attached surface instead of opening behind its back', async () => {
    const h = harness();
    h.subscribers.addListener('box1', () => {});
    const pending = offerBrowserOpen(h.deps, 'https://a.test');
    expect(h.prompts.all()).toHaveLength(1);
    expect(h.opened).toEqual([]);
    h.prompts.resolve(h.prompts.all()[0]?.ev.id ?? '', 'y', false, true);
    await expect(pending).resolves.toBe('opened-by-client');
    expect(h.opened).toEqual([]);
  });

  it('opens locally when a surface answers y without opening it itself', async () => {
    const h = harness();
    h.subscribers.addListener('box1', () => {});
    const pending = offerBrowserOpen(h.deps, 'https://a.test');
    // A client that rendered the unknown kind as a plain confirm.
    h.prompts.resolve(h.prompts.all()[0]?.ev.id ?? '', 'y');
    await expect(pending).resolves.toBe('opened-after-answer');
    expect(h.opened).toEqual(['https://a.test']);
  });

  it('only the first claim wins; a second answer is a no-op', async () => {
    const h = harness();
    h.subscribers.addListener('box1', () => {});
    const pending = offerBrowserOpen(h.deps, 'https://a.test');
    const id = h.prompts.all()[0]?.ev.id ?? '';
    expect(h.prompts.resolve(id, 'y', false, true)).toBe(true);
    expect(h.prompts.resolve(id, 'y', false, true)).toBe(false);
    await expect(pending).resolves.toBe('opened-by-client');
  });

  it('parks a link that still needs a human even with nothing streaming', async () => {
    // The tray and hub web read the mailbox over REST and are not subscribers,
    // so a strict-mode link must still be offered, not dropped.
    const h = harness({ autoApproveSafe: false });
    const pending = offerBrowserOpen(h.deps, 'https://a.test');
    const parked = h.prompts.all()[0];
    expect(parked?.ev.autoOpen).toBeUndefined();
    h.prompts.resolve(parked?.ev.id ?? '', 'n');
    await expect(pending).resolves.toBe('unclaimed');
    expect(h.opened).toEqual([]);
  });

  it('expires unclaimed without opening anything', async () => {
    const h = harness({ ttlMs: 5 });
    h.subscribers.addListener('box1', () => {});
    await expect(offerBrowserOpen(h.deps, 'https://a.test')).resolves.toBe('unclaimed');
    expect(h.opened).toEqual([]);
    expect(h.prompts.size()).toBe(0);
  });

  it('charges the budget when the link is offered, not when it is claimed', async () => {
    // The box's /rpc is answered before the offer is made, so a looping agent
    // fires the next open while this one is still parked. Recording only on the
    // claim would let every link in the loop see an empty window and be claimed
    // together — the tab spray the budget exists to stop.
    const h = harness();
    h.subscribers.addListener('box1', () => {});
    const first = offerBrowserOpen(h.deps, 'https://a.test');
    const second = offerBrowserOpen(h.deps, 'https://b.test');
    // Nothing has been claimed yet, and the burst limit is already spent.
    const third = offerBrowserOpen(h.deps, 'https://c.test');
    expect(h.prompts.all()).toHaveLength(3);
    expect(h.prompts.all()[2]?.ev.autoOpen).toBeUndefined(); // over budget: needs a human
    for (const p of h.prompts.all()) h.prompts.resolve(p.ev.id, 'n', true);
    await Promise.all([first, second, third]);
  });

  it('honours the blanket box.autoApproveHostActions on an over-budget link', async () => {
    // The pre-offer relay resolved these through askPrompt, which consults the
    // blanket opt-in; without it an unattended box would park and TTL-drop.
    const audited: string[] = [];
    const h = harness({ autoApproveSafe: false });
    h.prompts.setAutoApprovePolicy({
      shouldAutoApprove: () => true,
      audit: (_boxId, params) => audited.push(params.message),
    });
    await expect(offerBrowserOpen(h.deps, 'https://a.test')).resolves.toBe('opened-locally');
    expect(h.opened).toEqual(['https://a.test']);
    expect(audited).toHaveLength(1);
    expect(h.prompts.size()).toBe(0);
  });

  it('a control box still opens nothing under the blanket opt-in', async () => {
    const h = harness({ autoApproveSafe: false, controlPlane: true });
    h.prompts.setAutoApprovePolicy({ shouldAutoApprove: () => true, audit: () => {} });
    await expect(offerBrowserOpen(h.deps, 'https://a.test')).resolves.toBe('unclaimed');
    expect(h.opened).toEqual([]);
  });

  it('drops a duplicate link without offering or opening it', async () => {
    const h = harness();
    await expect(offerBrowserOpen(h.deps, 'https://a.test')).resolves.toBe('opened-locally');
    await expect(offerBrowserOpen(h.deps, 'https://a.test')).resolves.toBe('dropped');
    expect(h.opened).toEqual(['https://a.test']);
    expect(h.prompts.size()).toBe(0);
  });

  describe('box targets and login callbacks', () => {
    const LOGIN = `https://idp.test/authorize?redirect_uri=${encodeURIComponent('http://localhost:54545/callback')}`;

    function links(over: Partial<BoxLinkOps> & { pref?: OpenLinksIn; display?: boolean } = {}) {
      const inBox: string[] = [];
      const ops: BoxLinkOps = {
        preference: () => Promise.resolve(over.pref ?? 'host'),
        hasDisplay: () => Promise.resolve(over.display ?? true),
        openInBox: (_id, url) => {
          inBox.push(url);
          return Promise.resolve();
        },
        portDial: () => Promise.resolve(() => Promise.reject(new Error('unused'))),
        ...over,
      };
      return { ops, inBox };
    }

    function fakeForward() {
      const state = { opened: [] as number[], closed: 0 };
      const openForward: OpenLinkDeps['openForward'] = (o) => {
        state.opened.push(o.port);
        const forward: CallbackForward = {
          port: o.port,
          closed: Promise.resolve(),
          close: () => {
            state.closed += 1;
          },
        };
        return Promise.resolve({ ok: true, forward });
      };
      return { state, openForward };
    }

    it('opens straight in the box when that is the preference', async () => {
      const l = links({ pref: 'box' });
      const h = harness({ links: l.ops });
      await expect(offerBrowserOpen(h.deps, 'https://a.test')).resolves.toBe('opened-in-box');
      expect(l.inBox).toEqual(['https://a.test']);
      expect(h.opened).toEqual([]);
    });

    it('falls back to the host when the box has no desktop', async () => {
      const l = links({ pref: 'box', display: false });
      const h = harness({ links: l.ops });
      await expect(offerBrowserOpen(h.deps, 'https://a.test')).resolves.toBe('opened-locally');
      expect(l.inBox).toEqual([]);
    });

    it('asks with both targets under `ask`, and opens in the box on that pick', async () => {
      const l = links({ pref: 'ask' });
      const h = harness({ links: l.ops });
      const pending = offerBrowserOpen(h.deps, 'https://a.test');
      await new Promise((r) => setTimeout(r, 0));
      const ev = h.prompts.all()[0]?.ev;
      expect(ev?.autoOpen).toBeUndefined();
      expect(ev?.targets).toEqual(['host', 'box']);
      expect(ev?.preferredTarget).toBe('host');
      h.prompts.resolve(ev?.id ?? '', 'y', false, false, 'box');
      await expect(pending).resolves.toBe('opened-in-box');
      expect(l.inBox).toEqual(['https://a.test']);
      expect(h.opened).toEqual([]);
    });

    it('forwards a login callback before opening it here', async () => {
      const f = fakeForward();
      const h = harness({ links: links({ display: false }).ops, openForward: f.openForward });
      await expect(offerBrowserOpen(h.deps, LOGIN)).resolves.toBe('opened-locally');
      expect(f.state.opened).toEqual([54545]);
      expect(f.state.closed).toBe(0);
      expect(h.opened).toEqual([LOGIN]);
    });

    it('drops the forward when the human picks the box instead', async () => {
      const f = fakeForward();
      const h = harness({ links: links({ pref: 'ask' }).ops, openForward: f.openForward });
      const pending = offerBrowserOpen(h.deps, LOGIN);
      await new Promise((r) => setTimeout(r, 0));
      const ev = h.prompts.all()[0]?.ev;
      expect(ev?.callback).toEqual({ port: 54545, path: '/callback', forwarded: true });
      h.prompts.resolve(ev?.id ?? '', 'y', false, false, 'box');
      await expect(pending).resolves.toBe('opened-in-box');
      expect(f.state.closed).toBe(1);
    });

    it('says why a callback is not forwarded on a control box', async () => {
      const f = fakeForward();
      const h = harness({
        controlPlane: true,
        links: links({ display: false }).ops,
        openForward: f.openForward,
      });
      const pending = offerBrowserOpen(h.deps, LOGIN);
      await new Promise((r) => setTimeout(r, 0));
      const ev = h.prompts.all()[0]?.ev;
      expect(ev?.callback).toEqual({
        port: 54545,
        path: '/callback',
        forwarded: false,
        reason: 'remote-hub',
      });
      expect(f.state.opened).toEqual([]);
      h.prompts.resolve(ev?.id ?? '', 'n');
      await expect(pending).resolves.toBe('unclaimed');
    });

    it('reports a port that is taken here, and closes nothing it never opened', async () => {
      const h = harness({
        links: links({ display: false }).ops,
        openForward: () =>
          Promise.resolve({ ok: false, reason: 'port-in-use', message: 'port 54545 is taken' }),
      });
      h.subscribers.addListener('box1', () => {});
      const pending = offerBrowserOpen(h.deps, LOGIN);
      await new Promise((r) => setTimeout(r, 0));
      const ev = h.prompts.all()[0]?.ev;
      expect(ev?.callback?.reason).toBe('port-in-use');
      expect(ev?.targets).toBeUndefined();
      h.prompts.resolve(ev?.id ?? '', 'y', false, true);
      await expect(pending).resolves.toBe('opened-by-client');
    });

    it('closes the forward when the offer is dismissed', async () => {
      const f = fakeForward();
      const h = harness({ links: links({ display: false }).ops, openForward: f.openForward });
      h.subscribers.addListener('box1', () => {});
      const pending = offerBrowserOpen(h.deps, LOGIN);
      await new Promise((r) => setTimeout(r, 0));
      h.prompts.resolve(h.prompts.all()[0]?.ev.id ?? '', 'n', true);
      await expect(pending).resolves.toBe('unclaimed');
      expect(f.state.closed).toBe(1);
    });
  });
});
