import { atom, read, update } from 'claude-code';
import type { Color, EngineInterface, Register, RenderInput } from 'claude-code';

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
 * only its newest items, always with `sync=false`: the plugin never starts the
 * hub's GitHub PR sync. PRs a box makes arrive through the in-box `gh` shim;
 * the rest arrive when another client (tray, web UI) starts the sync.
 */
const TIMELINE_MS = 30_000;
const TIMELINE_LIMIT = 30;
const WORKSPACE_RETRY_MS = 60_000;
/** How often the hub is looked up again: soon after a failed poll, else rarely. */
const TARGET_RETRY_MS = 60_000;
const TARGET_REFRESH_MS = 10 * 60_000;
/**
 * Every Claude Code session on this machine runs this plugin, and each one used
 * to poll the hub itself: thirty sessions made the hub rebuild its box list six
 * times a second. One session fetches per interval and leaves the result in the
 * store sessions share; the rest read it. A claim older than CLAIM_MS is a
 * session that died mid-fetch, and a shared result older than SHARED_MAX_AGE_MS
 * is not shown: the session fetches for itself instead.
 */
const CLAIM_MS = 10_000;
const SHARED_MAX_AGE_MS = 30_000;
const ROLL_MAX = 5;
const SEEN_MAX = 300;

// The tag declines a snapshot an earlier version stored in another shape.
const snap = atom({ plugin: 'agentbox-status', key: 'snapshot' } as const, null, {
  shape: 'snapshot-4',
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
type Hub = { url: string; token: string };
type Ctx = { boxes: HubBox[]; managers: HubManager[]; sessionId: string; repo: Repo };

let polling = false;
let target: Hub | null = null;
let targetAt = 0;
let failed = false;
let polledAt = 0;
let workspaceId: string | null = null;
let workspaceCheckedAt = 0;
let timelineAt = 0;

/** The `agentbox` CLI, straight and through a login shell for an app with no PATH. */
const HUB_TARGET: readonly (readonly string[])[] = [
  ['agentbox', 'hub', 'target', '--json'],
  ['/bin/zsh', '-lc', 'agentbox hub target --json'],
];

/**
 * The hub to read: the configured one, else the one the `agentbox` CLI talks to
 * (`agentbox hub target`, the seam the tray follows): the remote control box
 * when one is configured, else this machine's hub. The boxes live there; this
 * machine's hub only mirrors them, without their agents' status.
 */
async function resolveHub($: EngineInterface, opts: Options): Promise<Hub | null> {
  const local = async (url: string): Promise<Hub | null> => {
    const home = await $.env.get('HOME');
    const path = expandHome(opts.tokenPath || '~/.agentbox/hub/token', home);
    const token = (await $.fs.read(path).catch(() => '')).trim();
    return token ? { url: url.replace(/\/+$/, ''), token } : null;
  };
  if (opts.hubUrl) return local(opts.hubUrl);
  for (const argv of HUB_TARGET) {
    const r = await $.process.run([...argv], { timeoutMs: 20_000 }).catch(() => null);
    if (r?.exitCode !== 0) continue;
    try {
      const t = JSON.parse(r.stdout) as { url?: string; token?: string };
      if (t.url && t.token) return { url: t.url.replace(/\/+$/, ''), token: t.token };
    } catch {
      // Not the JSON asked for: try the next way of running it.
    }
  }
  return local('http://127.0.0.1:8787');
}

async function hubGet<T>($: EngineInterface, hub: Hub, path: string): Promise<T> {
  const res = await $.http.fetch(`${hub.url}/api/v1/${path}`, {
    headers: { Authorization: `Bearer ${hub.token}` },
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return JSON.parse(res.text) as T;
}

type PollResult = {
  at: number;
  boxes: HubBox[];
  managers: HubManager[];
  approvals: HubApproval[];
};
type SharedPoll = { result?: PollResult; claimedAt?: number };

async function fetchPoll($: EngineInterface, hub: Hub, now: number): Promise<PollResult> {
  const [b, m, a] = await Promise.all([
    hubGet<{ boxes: HubBox[] }>($, hub, 'boxes'),
    hubGet<{ managers: HubManager[] }>($, hub, 'managers'),
    hubGet<{ approvals: HubApproval[] }>($, hub, 'approvals'),
  ]);
  return {
    at: now,
    boxes: b.boxes ?? [],
    managers: m.managers ?? [],
    approvals: a.approvals ?? [],
  };
}

/** This interval's hub read: another session's when it already made one, else ours. */
async function sharedPoll(
  $: EngineInterface,
  hub: Hub,
  now: number,
  intervalMs: number,
): Promise<PollResult> {
  const key = `poll:${hub.url}`;
  const held = await $.store.get(key, { isVersioned: true }).catch(() => null);
  const cur = (held?.value ?? {}) as SharedPoll;
  const result = cur.result;
  const usable = result && now - result.at < SHARED_MAX_AGE_MS ? result : undefined;
  if (usable && now - usable.at < intervalMs - 1_000) return usable;
  // Another session is fetching this interval: show the last result meanwhile.
  if (usable && cur.claimedAt && now - cur.claimedAt < CLAIM_MS) return usable;
  if (held) {
    const claim = await $.store
      .set(key, { ...cur, claimedAt: now }, { ifVersion: held.version })
      .catch(() => null);
    // Lost the claim to a session that got there first.
    if (claim && !claim.isSet && usable) return usable;
  }
  const fresh = await fetchPoll($, hub, now);
  await $.store.set(key, { result: fresh } satisfies SharedPoll).catch(() => {});
  return fresh;
}

async function poll($: EngineInterface, opts: Options): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    let now = await $.clock.now();
    if (!target || now - targetAt >= (failed ? TARGET_RETRY_MS : TARGET_REFRESH_MS)) {
      targetAt = now;
      const next = await resolveHub($, opts);
      if (next?.url !== target?.url) {
        workspaceId = null;
        workspaceCheckedAt = 0;
        timelineAt = 0;
      }
      target = next;
      now = await $.clock.now();
    }
    const hub = target;
    if (!hub) throw new Error('no hub');
    // Ticks come every LOCAL_POLL_MS; a remote hub skips them until its own is up.
    if (!isLocal(hub.url) && polledAt && now - polledAt < REMOTE_POLL_MS - 1_000) return;
    polledAt = now;
    const { boxes, managers, approvals } = await sharedPoll(
      $,
      hub,
      now,
      isLocal(hub.url) ? LOCAL_POLL_MS : REMOTE_POLL_MS,
    );
    const sessionId = await $.session.id();
    const repo: Repo = await $.session.repo().catch(() => null);
    const s = snapshot({ boxes, managers, approvals }, sessionId, repo);
    const ids = new Set([...s.session, ...s.project].map((x) => x.id));
    const n = approvals.filter((x) => ids.has(x.boxId)).length;
    // Write only on change: every write redraws whatever reads it.
    if (JSON.stringify(await read($, snap)) !== JSON.stringify(s)) await update($, snap, () => s);
    if ((await read($, pending)) !== n) await update($, pending, () => n);
    await announce($, approvals, s);

    // The ticker is extra: a timeline that fails must not blank the counts.
    if (now - timelineAt >= TIMELINE_MS) {
      timelineAt = now;
      await activity($, hub, { boxes, managers, sessionId, repo }, ids, now).catch(() => {});
    }
    const min = Math.floor(now / 60_000);
    if ((await read($, minute)) !== min) await update($, minute, () => min);
    failed = false;
  } catch {
    failed = true;
    // Hub down or no token: say nothing rather than a stale count.
    if ((await read($, snap)) !== null) await update($, snap, () => null);
  } finally {
    polling = false;
  }
}

async function activity(
  $: EngineInterface,
  hub: Hub,
  ctx: Ctx,
  scoped: ReadonlySet<string>,
  now: number,
): Promise<void> {
  if (!workspaceId && now - workspaceCheckedAt > WORKSPACE_RETRY_MS) {
    workspaceCheckedAt = now;
    const w = await hubGet<{ workspaces: HubWorkspace[] }>($, hub, 'workspaces');
    workspaceId = findWorkspace(w.workspaces ?? [], ctx.repo);
  }
  if (!workspaceId) return;

  const tl = await hubGet<{ items: TimelineItem[] }>(
    $,
    hub,
    `workspaces/${encodeURIComponent(workspaceId)}/timeline?limit=${TIMELINE_LIMIT}&sync=false`,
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

/** The row, or null where there is nothing to show: quiet in a repo with no boxes, unless the person asked for every box. */
async function band($: EngineInterface, e: RenderInput<'PromptHint' | 'AbovePrompt'>) {
  const s = await read($, snap);
  const t = await read($, ticker);
  const chosen = await read($, scope);
  const inRepo = s ? s.session.length + s.project.length : 0;
  const anywhere = s ? inRepo + s.other.length : 0;
  const visible = inRepo > 0 || t !== null || (chosen === 'all' && anywhere > 0);
  if (!s || !visible) return null;

  const els = $.ui.resolve(e);
  const { Box, Button, Text } = els;
  // The terminal draws no Svg; its table may still name one.
  const Svg = e.surface !== 'terminal' && 'Svg' in els ? els.Svg : undefined;
  const now = (await read($, minute)) * 60_000;
  const latest = t?.lines[t.lines.length - 1];
  const current = effectiveScope(chosen, s);
  const shown = counts(boxesIn(current, s));
  const footer = e.component === 'PromptHint';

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
          {/* The terminal's footer packs left: a full-width row pushes the hint line's right-hand items onto a row of their own. */}
          {footer ? <Text dimColor>{'\u00B7'}</Text> : null}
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
}

export const register: Register = (on, options) => {
  const opts = (options ?? {}) as Options;
  /** A page of the hub's web UI, for the menu's rows. */
  const web = (path = ''): string => `${target?.url ?? 'http://127.0.0.1:8787'}${path}`;

  on('session.start', async ($, e, next) => {
    const result = await next(e);
    // An earlier version kept a status entry, and one outlives a reload.
    $.ui.status(undefined);
    void poll($, opts);
    $.clock.every(LOCAL_POLL_MS, () => void poll($, opts));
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

  // One row: the AgentBox mark, a scope switch, the boxes in that scope by
  // state, and on the right the project's latest activity. On the terminal it
  // is a footer under the prompt's hint line, which keeps the engine's own line
  // and its pills; elsewhere it is the band above the prompt.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    if (e.surface !== 'terminal') return next(e);
    const row = await band($, e);
    const hint = await next(e);
    if (!row) return hint;
    const { Box } = $.ui.resolve(e);
    return (
      <Box flexDirection="column">
        {hint}
        {row}
      </Box>
    );
  });

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface === 'terminal' || e.props.hasSurvey) return next(e);
    return (await band($, e)) ?? next(e);
  });

  on('ui.render', { component: 'Pane', requestId: MENU }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e);
    const s = await read($, snap);
    const n = await read($, pending);
    const row = (b: BoxSummary) => (
      <Button
        key={b.id}
        plain
        onPress={() => openUrl($, web(`/boxes/${encodeURIComponent(b.id)}`))}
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
          <Button key="hub" label="Open hub" plain onPress={() => openUrl($, web())} />
          {n > 0 ? (
            <Button
              key="approvals"
              label={`${n} approval${n > 1 ? 's' : ''}`}
              plain
              onPress={() => openUrl($, web('/approvals'))}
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
