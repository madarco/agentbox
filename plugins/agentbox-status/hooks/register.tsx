import { atom, read, update } from 'claude-code';
import type { Color, EngineInterface, Register } from 'claude-code';

import type { BoxStatus, BoxSummary, Scope, Snapshot, Ticker } from '../types';
import { age, eventLines, findWorkspace, relevant } from './activity';
import type { HubWorkspace, TimelineItem } from './activity';
import { ICON_SVG } from './icon';
import { boxesIn, counts, effectiveScope, expandHome, nextScope, snapshot } from './scope';
import type { HubApproval, HubBox, HubManager, Repo } from './scope';
import { KIND_HEX, TICKER_HEIGHT, TICKER_WIDTH, tickerSvg } from './ticker';

/** A hub on this machine is cheap to ask; a remote one is asked less often. */
const LOCAL_POLL_MS = 5_000;
const REMOTE_POLL_MS = 15_000;
const MENU = 'agentbox-boxes';
/**
 * The timeline is most of what a poll costs, so it is read less often and
 * only its newest items. Reading it also starts the hub's GitHub PR sync,
 * which the hub runs at most once a minute: the other reads pass `sync=false`.
 */
const TIMELINE_MS = 30_000;
const GITHUB_SYNC_MS = 60_000;
const TIMELINE_LIMIT = 30;
const WORKSPACE_RETRY_MS = 60_000;
const ROLL_MAX = 5;
const SEEN_MAX = 300;

// The tag declines a snapshot an earlier version stored in another shape.
const snap = atom({ plugin: 'agentbox-status', key: 'snapshot' } as const, null, {
  shape: 'snapshot-3',
});
const scope = atom({ plugin: 'agentbox-status', key: 'scope' } as const, 'auto');
const pending = atom({ plugin: 'agentbox-status', key: 'approvals' } as const, 0);
const seen = atom({ plugin: 'agentbox-status', key: 'seenApprovals' } as const, []);
const ticker = atom({ plugin: 'agentbox-status', key: 'ticker' } as const, null);
const seenEvents = atom({ plugin: 'agentbox-status', key: 'seenEvents' } as const, []);
const minute = atom({ plugin: 'agentbox-status', key: 'minute' } as const, 0);

const COLOR: Partial<Record<BoxStatus, Color>> = {
  approval: 'warning',
  waiting: 'warning',
  working: 'success',
  error: 'error',
};

/** One glyph per scope: a Button with a one-glyph label is a control by itself. */
const SCOPE_GLYPH: Record<Exclude<Scope, 'auto'>, string> = {
  session: '\u25C9',
  project: '\u2302',
  all: '\u2200',
};

type Options = { hubUrl?: string; tokenPath?: string };
type Hub = { url: string; tokenPath: string };
type Ctx = { boxes: HubBox[]; managers: HubManager[]; sessionId: string; repo: Repo };

let polling = false;
let workspaceId: string | null = null;
let workspaceCheckedAt = 0;
let timelineAt = 0;
let syncAt = 0;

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
    const boxes = b.boxes ?? [];
    const managers = m.managers ?? [];
    const s = snapshot({ boxes, managers, approvals }, sessionId, repo);
    const ids = new Set([...s.session, ...s.project].map((x) => x.id));
    const n = approvals.filter((x) => ids.has(x.boxId)).length;
    // Write only on change: every write redraws whatever reads it.
    if (JSON.stringify(await read($, snap)) !== JSON.stringify(s)) await update($, snap, () => s);
    if ((await read($, pending)) !== n) await update($, pending, () => n);
    await announce($, approvals, s);

    // The ticker is extra: a timeline that fails must not blank the counts.
    const now = await $.clock.now();
    if (now - timelineAt >= TIMELINE_MS) {
      timelineAt = now;
      await activity($, hub, token, { boxes, managers, sessionId, repo }, ids, now).catch(() => {});
    }
    const min = Math.floor(now / 60_000);
    if ((await read($, minute)) !== min) await update($, minute, () => min);
  } catch {
    // Hub down or no token: say nothing rather than a stale count.
    if ((await read($, snap)) !== null) await update($, snap, () => null);
  } finally {
    polling = false;
  }
}

async function activity(
  $: EngineInterface,
  hub: Hub,
  token: string,
  ctx: Ctx,
  scoped: ReadonlySet<string>,
  now: number,
): Promise<void> {
  if (!workspaceId && now - workspaceCheckedAt > WORKSPACE_RETRY_MS) {
    workspaceCheckedAt = now;
    const w = await hubGet<{ workspaces: HubWorkspace[] }>($, hub, 'workspaces', token);
    workspaceId = findWorkspace(w.workspaces ?? [], ctx.repo);
  }
  if (!workspaceId) return;

  const sync = now - syncAt >= GITHUB_SYNC_MS;
  if (sync) syncAt = now;
  const tl = await hubGet<{ items: TimelineItem[] }>(
    $,
    hub,
    `workspaces/${encodeURIComponent(workspaceId)}/timeline?limit=${TIMELINE_LIMIT}` +
      (sync ? '' : '&sync=false'),
    token,
  ).catch(() => null);
  if (!tl) return;

  // Names come from the whole page, so a PR on a branch a box pushed earlier names it.
  const lines = eventLines(relevant(tl.items ?? [], ctx, scoped), ctx.boxes, tl.items ?? []);
  const newest = lines[0];
  if (!newest) return;

  const before = new Set(await read($, seenEvents));
  let nextTicker: Ticker | null = null;
  if (before.size === 0) {
    // First look this session: what is already there shows still, without a roll.
    nextTicker = { key: newest.id, lines: [newest], animate: false };
  } else {
    const fresh = lines.filter((l) => !before.has(l.id));
    if (fresh.length > 0) {
      nextTicker = { key: newest.id, lines: fresh.slice(0, ROLL_MAX).reverse(), animate: true };
    }
  }
  if (nextTicker) {
    const t = nextTicker;
    await update($, ticker, () => t);
    const ids = lines.map((l) => l.id);
    const kept = [...before].filter((id) => !ids.includes(id));
    await update($, seenEvents, () => [...ids, ...kept].slice(0, SEEN_MAX));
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

/** The menu is an inline pane sized to its rows: it opens by the prompt, Esc closes it. */
async function openMenu($: EngineInterface): Promise<void> {
  const s = await read($, snap);
  const boxes = s ? s.session.length + s.project.length : 0;
  const headings = s ? (s.session.length > 0 ? 1 : 0) + (s.project.length > 0 ? 1 : 0) : 0;
  await $.ui.open({
    id: MENU,
    title: 'AgentBox',
    focus: true,
    closeOnEscape: true,
    rows: Math.min(20, Math.max(3, boxes + headings + 2)),
  });
}

/**
 * Desktop draws only `https:` links as links, and the hub is `http:`, so a
 * menu row opens its page with the system's opener on the host instead.
 */
async function openUrl($: EngineInterface, url: string): Promise<void> {
  const r = await $.process.run(['open', url]).catch(() => null);
  if (r?.exitCode === 0) return;
  const x = await $.process.run(['xdg-open', url]).catch(() => null);
  if (x?.exitCode !== 0) $.ui.toast(`Open ${url} in a browser`, { timeoutMs: 8000 });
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
    // An earlier version kept a status entry, and one outlives a reload.
    $.ui.status(undefined);
    void poll($, hub);
    $.clock.every(isLocal(hub.url) ? LOCAL_POLL_MS : REMOTE_POLL_MS, () => void poll($, hub));
    // `/agentbox` is the host skill's; a refused name must not stop the polling.
    await $.command
      .register({ name: 'boxes', description: "Show this session's and this project's boxes" })
      .catch(() => {});
    return result;
  });

  on('command.run', { command: 'boxes' }, async ($) => {
    await openMenu($);
    return { text: 'AgentBox boxes opened.' };
  });

  // One row above the prompt: the AgentBox mark, a scope switch, the boxes in
  // that scope by state, and on the right the project's latest activity. Quiet
  // in a repo with no boxes, unless the person asked for every box.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, snap);
    const t = await read($, ticker);
    const chosen = await read($, scope);
    const inRepo = s ? s.session.length + s.project.length : 0;
    const anywhere = s ? inRepo + s.other.length : 0;
    const visible = inRepo > 0 || t !== null || (chosen === 'all' && anywhere > 0);
    if (e.props.hasSurvey || !s || !visible) return next(e);

    const els = $.ui.resolve(e);
    const { Box, Button, Text } = els;
    // The terminal draws no Svg; its table may still name one.
    const Svg = e.surface !== 'terminal' && 'Svg' in els ? els.Svg : undefined;
    const now = (await read($, minute)) * 60_000;
    const latest = t?.lines[t.lines.length - 1];
    const current = effectiveScope(chosen, s);
    const shown = counts(boxesIn(current, s));

    return (
      <Box flexDirection="row" alignItems="center" justifyContent="space-between" gap={1}>
        <Box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
          {Svg ? (
            <Svg key="icon" source={ICON_SVG} alt="AgentBox" width={12} height={12} />
          ) : (
            <Text>{'\u25A3'}</Text>
          )}
          <Text size="footnote" weight="semibold">
            AgentBox
          </Text>
          <Button
            key="scope"
            label={SCOPE_GLYPH[current]}
            plain
            dimColor
            onPress={() => update($, scope, () => nextScope(current))}
          />
          {shown.length === 0 ? (
            <Text size="footnote" dimColor>
              no boxes
            </Text>
          ) : (
            shown.map(([status, n]) => (
              <Text key={status} size="footnote">
                <Text color={COLOR[status] ?? 'inactive'}>{'\u25CF'}</Text> {n} {status}
              </Text>
            ))
          )}
        </Box>
        {t && latest ? (
          <Box flexDirection="row" alignItems="center" gap={1} flexShrink={1}>
            {Svg ? (
              <Svg
                key={`ticker-${t.key}`}
                source={tickerSvg(t.lines, t.animate)}
                alt={latest.text}
                width={TICKER_WIDTH}
                height={TICKER_HEIGHT}
              />
            ) : (
              <Text>
                <Text color={KIND_HEX[latest.kind]}>{'\u25CF'}</Text>{' '}
                <Text dimColor>{latest.text}</Text>
              </Text>
            )}
            {now > 0 ? (
              <Text size="footnote" dimColor>
                {age(latest.at, now)}
              </Text>
            ) : null}
          </Box>
        ) : null}
      </Box>
    );
  });

  on('ui.render', { component: 'Pane', requestId: MENU }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e);
    const s = await read($, snap);
    const n = await read($, pending);
    const row = (b: BoxSummary) => (
      <Button
        key={b.id}
        plain
        onPress={() => openUrl($, `${hub.url}/boxes/${encodeURIComponent(b.id)}`)}
      >
        <Text color={COLOR[b.status] ?? 'inactive'}>{'\u25CF'}</Text> {b.name}{' '}
        <Text dimColor>{b.status}</Text>
      </Button>
    );
    return (
      <Box flexDirection="column">
        {!s ? <Text dimColor>The AgentBox hub is not reachable.</Text> : null}
        {s && s.session.length > 0 ? (
          <Text key="h-session" weight="semibold">
            This session
          </Text>
        ) : null}
        {s ? s.session.map(row) : null}
        {s && s.project.length > 0 ? (
          <Text key="h-project" weight="semibold">
            This project
          </Text>
        ) : null}
        {s ? s.project.map(row) : null}
        {s && s.session.length + s.project.length === 0 ? (
          <Text dimColor>No boxes in this project.</Text>
        ) : null}
        <Box flexDirection="row" gap="md">
          <Button key="hub" label="Open hub" plain onPress={() => openUrl($, hub.url)} />
          {n > 0 ? (
            <Button
              key="approvals"
              label={`${n} approval${n > 1 ? 's' : ''}`}
              plain
              onPress={() => openUrl($, `${hub.url}/approvals`)}
            />
          ) : null}
          <Button
            key="close"
            label="Close"
            role="dismiss"
            plain
            onPress={() => $.ui.close({ id: MENU })}
          />
        </Box>
      </Box>
    );
  });
};
