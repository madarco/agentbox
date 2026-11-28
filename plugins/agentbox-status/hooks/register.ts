import { atom, read, update } from 'claude-code';
import type { EngineInterface, Register } from 'claude-code';

import type { Snapshot } from '../types';
import { expandHome, snapshot, statusLine } from './scope';
import type { HubApproval, HubBox, HubManager, Repo } from './scope';

/** A hub on this machine is cheap to ask; a remote one is asked less often. */
const LOCAL_POLL_MS = 5_000;
const REMOTE_POLL_MS = 15_000;

const seen = atom({ plugin: 'agentbox-status', key: 'seenApprovals' } as const, []);

type Options = { hubUrl?: string; tokenPath?: string };
type Hub = { url: string; tokenPath: string };

let polling = false;

async function hubGet<T>($: EngineInterface, hub: Hub, path: string, token: string): Promise<T> {
  const res = await $.http.fetch(`${hub.url}/api/v1/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return JSON.parse(res.text) as T;
}

async function poll($: EngineInterface, hub: Hub): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const home = await $.env.get('HOME');
    const token = (await $.fs.read(expandHome(hub.tokenPath, home))).trim();
    const [b, m, a] = await Promise.all([
      hubGet<{ boxes: HubBox[] }>($, hub, 'boxes', token),
      hubGet<{ managers: HubManager[] }>($, hub, 'managers', token),
      hubGet<{ approvals: HubApproval[] }>($, hub, 'approvals', token),
    ]);
    const sessionId = await $.session.id();
    const repo: Repo = await $.session.repo().catch(() => null);
    const approvals = a.approvals ?? [];
    const s = snapshot(
      { boxes: b.boxes ?? [], managers: m.managers ?? [], approvals },
      sessionId,
      repo,
    );
    $.ui.status(statusLine(s));
    await announce($, approvals, s);
  } catch {
    // Hub down or no token: say nothing rather than a stale count.
    $.ui.status(undefined);
  } finally {
    polling = false;
  }
}

async function announce($: EngineInterface, approvals: readonly HubApproval[], s: Snapshot) {
  const names = new Map([...s.session, ...s.project].map((b) => [b.id, b.name]));
  const before = new Set(await read($, seen));
  for (const a of approvals) {
    if (!names.has(a.boxId) || before.has(a.id)) continue;
    const msg = a.message ? `: ${a.message.slice(0, 160)}` : '';
    $.ui.toast(`Box ${names.get(a.boxId)} needs approval${msg}`, { timeoutMs: 10000 });
  }
  // Keep only ids still pending so the list does not grow for the session's life.
  await update($, seen, () => approvals.map((a) => a.id));
}

function isLocal(url: string): boolean {
  const host = /^[a-z]+:\/\/(\[[^\]]+\]|[^/:]+)/i.exec(url)?.[1]?.toLowerCase();
  return host === 'localhost' || host === '[::1]' || host?.startsWith('127.') === true;
}

export const register: Register = (on, options) => {
  const opts = (options ?? {}) as Options;
  const hub: Hub = {
    url: (opts.hubUrl || 'http://127.0.0.1:8787').replace(/\/+$/, ''),
    tokenPath: opts.tokenPath || '~/.agentbox/hub/token',
  };

  on('session.start', async ($, e, next) => {
    const result = await next(e);
    void poll($, hub);
    $.clock.every(isLocal(hub.url) ? LOCAL_POLL_MS : REMOTE_POLL_MS, () => void poll($, hub));
    return result;
  });
};
