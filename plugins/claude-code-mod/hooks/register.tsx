import { atom, read, update } from 'claude-code';
import type { Color, EngineInterface, Register } from 'claude-code';

import type { BoxStatus, BoxSummary, Snapshot } from '../types';
import { counts, expandHome, snapshot, statusLine } from './scope';
import type { HubApproval, HubBox, HubManager, Repo } from './scope';

const POLL_MS = 5000;

const snap = atom({ plugin: 'agentbox', key: 'snapshot' } as const, null);
const seen = atom({ plugin: 'agentbox', key: 'seenApprovals' } as const, []);

const COLOR: Partial<Record<BoxStatus, Color>> = {
  approval: 'warning',
  waiting: 'warning',
  working: 'success',
  error: 'error',
};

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
    const next = snapshot(
      { boxes: b.boxes ?? [], managers: m.managers ?? [], approvals: a.approvals ?? [] },
      sessionId,
      repo,
    );
    await update($, snap, () => next);
    $.ui.status(statusLine(next));
    await announce($, a.approvals ?? [], next);
  } catch {
    // Hub down or no token: say nothing rather than a stale count.
    await update($, snap, () => null);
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

export const register: Register = (on, options) => {
  const opts = (options ?? {}) as Options;
  const hub: Hub = {
    url: (opts.hubUrl || 'http://127.0.0.1:8787').replace(/\/+$/, ''),
    tokenPath: opts.tokenPath || '~/.agentbox/hub/token',
  };

  on('session.start', async ($, e, next) => {
    const result = await next(e);
    void poll($, hub);
    $.clock.every(POLL_MS, () => void poll($, hub));
    return result;
  });

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, snap);
    if (e.props.hasSurvey || !s || s.session.length + s.project.length === 0) return next(e);

    const { Box, Text } = $.ui.resolve(e);
    const group = (label: string, boxes: readonly BoxSummary[], key: string) => (
      <Text key={key}>
        <Text dimColor>{label} </Text>
        {counts(boxes).map(([status, n], i) => (
          <Text key={status} color={COLOR[status]}>
            {i > 0 ? ', ' : ''}
            {n} {status}
          </Text>
        ))}
      </Text>
    );

    return (
      <Box flexDirection="row">
        <Text weight="bold">boxes </Text>
        {s.session.length > 0 ? group('this session:', s.session, 'session') : null}
        {s.session.length > 0 && s.project.length > 0 ? <Text dimColor> · </Text> : null}
        {s.project.length > 0
          ? group(s.session.length > 0 ? 'project:' : 'this project:', s.project, 'project')
          : null}
      </Box>
    );
  });
};
