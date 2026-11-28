import { atom, read, update } from 'claude-code';
import type { Color, EngineInterface, Register } from 'claude-code';

import type { BoxStatus, BoxSummary, Snapshot } from '../types';
import { ICON_SVG } from './icon';
import { counts, expandHome, snapshot } from './scope';
import type { HubApproval, HubBox, HubManager, Repo } from './scope';

/** A hub on this machine is cheap to ask; a remote one is asked less often. */
const LOCAL_POLL_MS = 5_000;
const REMOTE_POLL_MS = 15_000;
const MENU = 'agentbox-boxes';

// The tag declines a snapshot an earlier version stored in another shape.
const snap = atom({ plugin: 'agentbox-status', key: 'snapshot' } as const, null, {
  shape: 'snapshot-2',
});
const pending = atom({ plugin: 'agentbox-status', key: 'approvals' } as const, 0);
const seen = atom({ plugin: 'agentbox-status', key: 'seenApprovals' } as const, []);

const COLOR: Partial<Record<BoxStatus, Color>> = {
  approval: 'warning',
  waiting: 'warning',
  working: 'success',
  error: 'error',
};

/** `inactive` draws black on desktop; a quiet state's dot should read grey. */
const IDLE_HEX = '#9ca3af';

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
    const ids = new Set([...s.session, ...s.project].map((x) => x.id));
    const n = approvals.filter((x) => ids.has(x.boxId)).length;
    // Write only on change: every write redraws whatever reads it.
    if (JSON.stringify(await read($, snap)) !== JSON.stringify(s)) await update($, snap, () => s);
    if ((await read($, pending)) !== n) await update($, pending, () => n);
    await announce($, approvals, s);
  } catch {
    // Hub down or no token: say nothing rather than a stale count.
    if ((await read($, snap)) !== null) await update($, snap, () => null);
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

  // One row above the prompt: the session's and the project's boxes by state,
  // a press on the counts opens the menu. Nothing when there are none.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, snap);
    const shown = s ? counts([...s.session, ...s.project]) : [];
    if (e.props.hasSurvey || shown.length === 0) return next(e);

    const els = $.ui.resolve(e);
    const { Box, Button, Text } = els;
    const graphical = e.surface !== 'terminal';
    // The terminal draws no Svg; its table may still name one.
    const Svg = graphical && 'Svg' in els ? els.Svg : undefined;
    const size = graphical ? ('footnote' as const) : undefined;

    return (
      <Box flexDirection="row" alignItems="center" gap="xs">
        {/* In a Box of its own: an Svg alone sits on the text baseline, high in the row. */}
        {Svg ? (
          <Box alignItems="center" justifyContent="center">
            <Svg key="icon" source={ICON_SVG} alt="AgentBox" width={12} height={12} />
          </Box>
        ) : (
          <Text>{'\u25A3'}</Text>
        )}
        <Text size={size} weight="semibold">
          AgentBox
        </Text>
        {/* Not plain on desktop: the app's own button is the pill around the counts. */}
        <Button
          key="agentbox"
          {...(graphical ? {} : { plain: true as const })}
          onPress={() => openMenu($)}
        >
          {shown.flatMap(([status, n], i) => [
            <Text
              key={`${status}-dot`}
              size={size}
              color={COLOR[status] ?? (graphical ? IDLE_HEX : 'inactive')}
            >
              {i === 0 ? '\u25CF' : '  \u25CF'}
            </Text>,
            <Text key={status} size={size}>{` ${n} ${status}`}</Text>,
          ])}
        </Button>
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
