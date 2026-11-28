import { atom, read, update } from 'claude-code';
import type { Color, EngineInterface, Register } from 'claude-code';

import type { BoxStatus, Scope, Snapshot, Ticker } from '../types';
import { age, eventLines, findWorkspace, relevant } from './activity';
import type { HubWorkspace, TimelineItem } from './activity';
import {
  boxesIn,
  counts,
  effectiveScope,
  expandHome,
  nextScope,
  snapshot,
  statusLine,
} from './scope';
import type { HubApproval, HubBox, HubManager, Repo } from './scope';
import { ICON_SVG, KIND_HEX, TICKER_HEIGHT, rollMs, tickerSvg, tickerWidth } from './ticker';

const POLL_MS = 5000;
const WORKSPACE_RETRY_MS = 60_000;
const ROLL_MAX = 5;
const SEEN_MAX = 300;

const snap = atom({ plugin: 'agentbox-status', key: 'snapshot' } as const, null);
const seen = atom({ plugin: 'agentbox-status', key: 'seenApprovals' } as const, []);
const ticker = atom({ plugin: 'agentbox-status', key: 'ticker' } as const, null);
const seenEvents = atom({ plugin: 'agentbox-status', key: 'seenEvents' } as const, []);
const minute = atom({ plugin: 'agentbox-status', key: 'minute' } as const, 0);
const scope = atom({ plugin: 'agentbox-status', key: 'scope' } as const, 'auto');

/** A neutral fill that reads on the light and the dark desktop theme. */
const CHIP = 'rgba(127, 127, 127, 0.12)';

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

/** A snapshot an older version stored lacks fields added since; `$.state` survives a reload. */
function withDefaults(s: Snapshot | null): Snapshot | null {
  if (!s) return null;
  return {
    session: s.session ?? [],
    project: s.project ?? [],
    other: s.other ?? [],
    approvals: s.approvals ?? 0,
  };
}

type Options = { hubUrl?: string; tokenPath?: string };
type Hub = { url: string; tokenPath: string };
type Ctx = {
  boxes: HubBox[];
  managers: HubManager[];
  sessionId: string;
  repo: Repo;
};

let polling = false;
let workspaceId: string | null = null;
let workspaceCheckedAt = 0;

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
    const boxes = b.boxes ?? [];
    const managers = m.managers ?? [];
    const next = snapshot({ boxes, managers, approvals: a.approvals ?? [] }, sessionId, repo);

    // Write only on change: every write redraws the band, and a redraw may
    // restart the ticker's animation.
    const prev = await read($, snap);
    if (JSON.stringify(prev) !== JSON.stringify(next)) await update($, snap, () => next);
    $.ui.status(statusLine(next));
    await announce($, a.approvals ?? [], next);

    // The ticker is extra: a timeline that fails must not blank the counts.
    const scoped = new Set([...next.session, ...next.project].map((x) => x.id));
    await activity($, hub, token, { boxes, managers, sessionId, repo }, scoped).catch(() => {});

    const min = Math.floor((await $.clock.now()) / 60_000);
    if ((await read($, minute)) !== min) await update($, minute, () => min);
  } catch {
    // Hub down or no token: say nothing rather than a stale count.
    await update($, snap, () => null);
    $.ui.status(undefined);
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
): Promise<void> {
  const now = await $.clock.now();
  if (!workspaceId && now - workspaceCheckedAt > WORKSPACE_RETRY_MS) {
    workspaceCheckedAt = now;
    const w = await hubGet<{ workspaces: HubWorkspace[] }>($, hub, 'workspaces', token);
    workspaceId = findWorkspace(w.workspaces ?? [], ctx.repo);
  }
  if (!workspaceId) return;

  const tl = await hubGet<{ items: TimelineItem[] }>(
    $,
    hub,
    `workspaces/${encodeURIComponent(workspaceId)}/timeline`,
    token,
  ).catch(() => null);
  if (!tl) return;

  // Names come from the whole timeline, so a PR on a branch a box pushed earlier names it.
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
      nextTicker = {
        key: newest.id,
        lines: fresh.slice(0, ROLL_MAX).reverse(),
        animate: true,
      };
    }
  }
  if (nextTicker) {
    const t = nextTicker;
    await update($, ticker, () => t);
    if (t.animate) $.clock.after(rollMs(t.lines.length) + 500, () => void settle($, t.key));
    const ids = lines.map((l) => l.id);
    const kept = [...before].filter((id) => !ids.includes(id));
    await update($, seenEvents, () => [...ids, ...kept].slice(0, SEEN_MAX));
  }
}

/** Once the roll ends the band draws the newest line as text, which a redraw cannot restart. */
async function settle($: EngineInterface, key: string): Promise<void> {
  const t = await read($, ticker);
  if (!t || t.key !== key || !t.animate) return;
  const last = t.lines[t.lines.length - 1];
  if (last) await update($, ticker, () => ({ key, lines: [last], animate: false }));
}

async function announce($: EngineInterface, approvals: readonly HubApproval[], s: Snapshot) {
  const names = new Map([...s.session, ...s.project].map((b) => [b.id, b.name]));
  const before = new Set(await read($, seen));
  for (const a of approvals) {
    if (!names.has(a.boxId) || before.has(a.id)) continue;
    const msg = a.message ? `: ${a.message.slice(0, 160)}` : '';
    $.ui.toast(`Box ${names.get(a.boxId)} needs approval${msg}`, {
      timeoutMs: 10000,
    });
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
    const s = withDefaults(await read($, snap));
    const t = await read($, ticker);
    const chosen = await read($, scope);
    const inRepo = s ? s.session.length + s.project.length : 0;
    const anywhere = s ? inRepo + s.other.length : 0;
    // Quiet in a repo with no boxes, unless the person asked for every box.
    const visible = inRepo > 0 || t !== null || (chosen === 'all' && anywhere > 0);
    if (e.props.hasSurvey || !s || !visible) return next(e);

    const els = $.ui.resolve(e);
    const { Box, Button, Text } = els;
    const graphical = e.surface !== 'terminal';
    // The terminal draws no Svg; its table may still name one.
    const Svg = graphical && 'Svg' in els ? els.Svg : undefined;
    const now = (await read($, minute)) * 60_000;
    const latest = t?.lines[t.lines.length - 1];
    const current = effectiveScope(chosen, s);
    const shown = counts(boxesIn(current, s));
    const chip = graphical ? { backgroundColor: CHIP, paddingX: 'sm' as const } : {};
    const card = graphical
      ? {
          borderStyle: 'round',
          borderColor: 'promptBorder' as const,
          paddingX: 'sm' as const,
          paddingY: 'xs' as const,
        }
      : {};

    return (
      <Box
        flexDirection="row"
        alignItems="center"
        justifyContent="space-between"
        gap="sm"
        {...card}
      >
        <Box flexDirection="row" alignItems="center" gap="sm" flexShrink={0}>
          {Svg ? (
            <Box backgroundColor={CHIP} padding="xs">
              <Svg key="icon" source={ICON_SVG} alt="AgentBox" width={16} height={16} />
            </Box>
          ) : (
            <Text>{'\u25A3'}</Text>
          )}
          <Text weight="bold">AgentBox</Text>
          {graphical ? <Text dimColor>{'\u2502'}</Text> : null}
          <Box {...chip}>
            <Button key="scope" plain onPress={() => update($, scope, () => nextScope(current))}>
              <Text dimColor>{SCOPE_GLYPH[current]}</Text>
              {shown.length === 0 ? (
                <Text dimColor> no boxes</Text>
              ) : (
                shown.flatMap(([status, n]) => [
                  <Text key={`${status}-dot`} color={COLOR[status] ?? 'inactive'}>
                    {'  \u25CF'}
                  </Text>,
                  <Text key={status}>{` ${n} ${status}`}</Text>,
                ])
              )}
            </Button>
          </Box>
        </Box>
        {t && latest ? (
          <Box
            flexDirection="row"
            alignItems="center"
            gap="sm"
            flexShrink={1}
            {...(graphical
              ? { backgroundColor: `${KIND_HEX[latest.kind]}1f`, paddingX: 'sm' as const }
              : {})}
          >
            {Svg && t.animate ? (
              <Svg
                key={`ticker-${t.key}`}
                source={tickerSvg(t.lines, true)}
                alt={latest.text}
                width={tickerWidth(t.lines)}
                height={TICKER_HEIGHT}
              />
            ) : graphical ? (
              <Text>
                <Text color={KIND_HEX[latest.kind]}>{'\u25CF'}</Text>{' '}
                <Text weight="semibold" color={KIND_HEX[latest.kind]}>
                  {latest.title}
                </Text>
                {latest.detail ? <Text dimColor>{` \u00B7 ${latest.detail}`}</Text> : null}
              </Text>
            ) : (
              <Text>
                <Text color={KIND_HEX[latest.kind]}>{'\u25CF'}</Text>{' '}
                <Text dimColor>{latest.text}</Text>
              </Text>
            )}
            {now > 0 ? (
              <Box {...(graphical ? { backgroundColor: CHIP, paddingX: 'xs' as const } : {})}>
                <Text size="footnote" dimColor>
                  {age(latest.at, now)}
                </Text>
              </Box>
            ) : null}
          </Box>
        ) : null}
      </Box>
    );
  });
};
