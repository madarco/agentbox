import { expect, test } from 'claude-code/testing';
import type { On } from 'claude-code';
import type { Engine } from 'claude-code/testing';

import { eventLines, findWorkspace, relevant } from '../hooks/activity';
import { normalizeRemote, snapshot } from '../hooks/scope';
import { tickerSvg } from '../hooks/ticker';

// The module's types have no timers; the test runner does.
const timer = (globalThis as unknown as { setTimeout: (f: () => void, ms: number) => void })
  .setTimeout;

const SESSION = 'sess-1';
const ROOT = '/Users/me/proj';

const HUB: Record<string, unknown> = {
  boxes: {
    boxes: [
      {
        id: 'b1',
        name: 'one',
        state: 'running',
        lastAgent: 'claude',
        agentStatus: { claude: { state: 'working' } },
        managerId: 'm1',
      },
      {
        id: 'b2',
        name: 'two',
        state: 'running',
        agent: 'claude',
        agentStatus: { claude: { state: 'idle' } },
        managerId: 'm1',
      },
      {
        // A remote hub's own clone: the origin ties it to this checkout.
        id: 'b3',
        name: 'three',
        state: 'running',
        agent: 'claude',
        agentStatus: { claude: { state: 'idle' } },
        projectRoot: '/tmp/agentbox-hub-worker-1',
        originUrl: 'git@github.com:me/proj.git',
      },
      { id: 'b4', name: 'four', state: 'paused', projectRoot: ROOT },
      {
        id: 'b5',
        name: 'elsewhere',
        state: 'running',
        agentStatus: { codex: { state: 'idle' } },
        projectRoot: '/other',
      },
      // Running with no agent state reported: not idle.
      { id: 'b6', name: 'six', state: 'running', agentStatus: {}, projectRoot: '/other' },
    ],
  },
  managers: {
    managers: [{ id: 'm1', sessionId: SESSION, boxIds: ['b1', 'b2'] }],
  },
  approvals: {
    approvals: [{ id: 'a1', boxId: 'b2', message: 'push to origin?' }],
  },
  workspaces: {
    workspaces: [
      {
        id: 'w0',
        root: '/elsewhere',
        projects: [{ repoUrl: 'https://github.com/x/y' }],
      },
      {
        id: 'w1',
        root: '/Users/me',
        projects: [{ repoUrl: 'https://github.com/me/proj.git' }],
      },
    ],
  },
  'workspaces/w1/timeline': {
    items: [
      {
        id: 'e3',
        type: 'pr.merged',
        at: '2026-11-28T10:03:00Z',
        boxName: 'one',
        pr: { repo: 'me/proj', number: 7 },
      },
      {
        id: 'e2',
        type: 'git.push',
        at: '2026-11-28T10:02:00Z',
        boxId: 'b1',
        boxName: 'one',
        additions: 12,
        deletions: 3,
      },
      {
        id: 'e1',
        type: 'git.push',
        at: '2026-11-28T10:01:00Z',
        boxId: 'b5',
        boxName: 'elsewhere',
      },
      {
        id: 'e0',
        type: 'task.created',
        at: '2026-11-28T10:00:00Z',
        managerId: 'm1',
      },
    ],
  },
};

type Out = {
  statuses: Array<string | undefined>;
  toasts: string[];
  opened?: string[];
  ran?: string[][];
  urls?: string[];
  auth?: string[];
  /** What `agentbox hub target --json` prints; absent, the CLI is not there. */
  target?: string;
};

/** The hint line under the prompt, where the terminal draws the row. */
const FOOTER = {
  plugin: 'agentbox-status',
  component: 'PromptHint',
  requestId: 'hint',
  props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
} as const;

const BAND = {
  plugin: 'agentbox-status',
  component: 'AbovePrompt',
  requestId: 'band',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const;

const MENU = {
  plugin: 'agentbox-status',
  component: 'Pane',
  requestId: 'agentbox-boxes',
  props: {
    title: 'AgentBox',
    isFocused: true,
    bodyColumns: 80,
    placement: 'inline',
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const;

async function started($: Engine, on: On, out: Out) {
  engine(on, out);
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true });
  // The first poll runs off session.start without being awaited.
  await new Promise<void>((r) => timer(r, 20));
}

function engine(on: On, out: Out) {
  on('env.get', () => ({ value: '/Users/me' }));
  on('fs.read', () => ({ value: 'tok\n' }));
  on('http.fetch', (_, e) => {
    out.urls?.push(String(e.url));
    out.auth?.push(String((e.init?.headers as Record<string, string> | undefined)?.Authorization));
    const path = (String(e.url).split('/api/v1/')[1] ?? '').split('?')[0] ?? '';
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(HUB[path]) } };
  });
  on('session.id', () => ({ value: SESSION }));
  on('session.repo', () => ({
    value: { root: ROOT, remote: 'https://github.com/me/proj', internal: false, name: null },
  }));
  on('ui.status', (_, e) => {
    out.statuses.push(e.text);
    return { value: undefined };
  });
  on('ui.toast', (_, e) => {
    out.toasts.push(String(e.text));
    return { value: undefined };
  });
  on('clock.every', () => ({ value: undefined }));
  on('clock.now', () => ({ value: Date.parse('2026-11-28T10:05:00Z') }));
  on('command.register', (_, e) => ({ value: { command: e.name } }));
  on('process.run', (_, e) => {
    const argv = [...(e.argv as string[])];
    out.ran?.push(argv);
    const asksTarget = argv.join(' ').includes('hub target');
    return {
      value: {
        exitCode: asksTarget && !out.target ? 127 : 0,
        stdout: asksTarget ? (out.target ?? '') : '',
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });
  on('ui.open', (_, e) => {
    out.opened?.push(String(e.id));
    return { value: { isPlaced: true } };
  });
  on('session.start', (_, e) => ({ cwd: e.cwd }));
}

test('the band counts the session boxes on both surfaces; an approval toasts once', async ($, on) => {
  const out: Out = { statuses: [], toasts: [], urls: [] };
  await started($, on, out);
  // A page of 30, and never the hub's GitHub sync.
  expect(out.urls?.filter((u) => u.includes('/timeline'))).toEqual([
    'http://127.0.0.1:8787/api/v1/workspaces/w1/timeline?limit=30&sync=false',
  ]);
  // The terminal draws the row as a footer under the hint line; elsewhere above the prompt.
  for (const site of [
    { ...FOOTER, surface: 'terminal' },
    { ...BAND, surface: 'desktop' },
  ] as const) {
    const ui = await $.ui.mount(site);
    expect(await ui.find({ type: 'Text', text: /1 approval/ })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: /1 paused/ })).toBeUndefined();
    expect((await ui.find({ type: 'Text', text: /^2m$/ }))?.text).toBe('2m');
    await ui.unmount();
  }
  const term = await $.ui.mount({ ...FOOTER, surface: 'terminal' });
  expect((await term.find({ type: 'Text', text: /PR #7 merged/ }))?.text).toContain('one');
  await term.unmount();
  const above = await $.ui.mount({ ...BAND, surface: 'terminal' });
  expect(await above.find({ type: 'Text', text: /AgentBox/ })).toBeUndefined();
  await above.unmount();
  const desk = await $.ui.mount({ ...BAND, surface: 'desktop' });
  expect((await desk.findAll({ type: 'Svg' })).length).toBe(2);
  await desk.unmount();
  expect(out.toasts).toEqual(['Box two needs approval: push to origin?']);
  // Only the clearing of an earlier version's status entry.
  expect(out.statuses).toEqual([undefined]);
});

test('the hub is the one the agentbox CLI talks to', async ($, on) => {
  const out: Out = { statuses: [], toasts: [], urls: [], auth: [], ran: [] };
  out.target = JSON.stringify({ mode: 'remote', url: 'https://hub.example/', token: 'remote' });
  await started($, on, out);
  expect(out.ran?.[0]).toEqual(['agentbox', 'hub', 'target', '--json']);
  expect(out.urls?.[0]).toBe('https://hub.example/api/v1/boxes');
  expect(new Set(out.auth)).toEqual(new Set(['Bearer remote']));
});

test('the scope switch cycles session, project, all', async ($, on) => {
  await started($, on, { statuses: [], toasts: [] });
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' });
  const idle = async () => (await ui.find({ type: 'Text', text: /idle/ }))?.text;

  expect(await idle()).toBeUndefined();
  await ui.press({ key: 'scope' });
  expect(await ui.find({ type: 'Text', text: /1 paused/ })).toBeDefined();
  expect(await idle()).toContain('1 idle');
  await ui.press({ key: 'scope' });
  expect(await idle()).toContain('2 idle');
  await ui.press({ key: 'scope' });
  expect(await ui.find({ type: 'Text', text: /1 paused/ })).toBeUndefined();
  await ui.unmount();
});

test('the menu lists the session and project boxes', async ($, on) => {
  const out: Out = { statuses: [], toasts: [], ran: [] };
  await started($, on, out);
  const ui = await $.ui.mount({ ...MENU, surface: 'desktop' });
  expect(await ui.find({ type: 'Text', text: /^This session$/ })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /^This project$/ })).toBeDefined();
  expect(await ui.find({ type: 'Button', key: 'b4' })).toBeDefined();
  expect(await ui.find({ type: 'Button', key: 'b5' })).toBeUndefined();
  await ui.press({ key: 'b4' });
  expect(out.ran?.filter((a) => a[0] === 'open')).toEqual([
    ['open', 'http://127.0.0.1:8787/boxes/b4'],
  ]);
  await ui.unmount();
});

test('activity: the workspace by remote, this repo only, newest first', () => {
  const ws = (HUB.workspaces as { workspaces: never[] }).workspaces;
  expect(findWorkspace(ws, { root: '/nope', remote: 'git@github.com:me/proj.git' })).toBe('w1');
  const items = (HUB['workspaces/w1/timeline'] as { items: never[] }).items;
  const ctx = {
    boxes: (HUB.boxes as { boxes: never[] }).boxes,
    managers: (HUB.managers as { managers: never[] }).managers,
    sessionId: SESSION,
    repo: { root: ROOT, remote: 'https://github.com/me/proj' },
  };
  const lines = eventLines(relevant(items, ctx, new Set(['b1', 'b2', 'b3', 'b4'])));
  expect(lines.map((l) => l.text)).toEqual(['one · PR #7 merged', 'one pushed +12 -3']);
});

test('a PR event names its box by branch, else shows the branch', () => {
  const boxes = [{ id: 'b9', name: 'bench1', branch: 'agentbox/bench1' }];
  const items = [
    {
      id: 'p1',
      type: 'pr.opened',
      at: '2026-11-28T10:03:00Z',
      branch: 'agentbox/bench1',
      pr: { number: 8 },
    },
    {
      id: 'p2',
      type: 'pr.merged',
      at: '2026-11-28T10:02:00Z',
      branch: 'feat/pushed',
      pr: { number: 9 },
    },
    {
      id: 'p3',
      type: 'pr.opened',
      at: '2026-11-28T10:01:00Z',
      branch: 'feat/host',
      pr: { number: 10 },
    },
    {
      id: 'g1',
      type: 'git.push',
      at: '2026-11-28T10:00:00Z',
      branch: 'feat/pushed',
      boxName: 'gone-box',
    },
  ];
  expect(eventLines(items, boxes).map((l) => l.text)).toEqual([
    'bench1 · PR #8 opened',
    'gone-box · PR #9 merged',
    'PR #10 opened · feat/host',
    'gone-box pushed',
  ]);
});

test('ticker: a roll animates, a still line does not', () => {
  const l = (id: string, text: string) => ({
    id,
    kind: 'push' as const,
    text,
    at: '2026-11-28T10:00:00Z',
  });
  const roll = tickerSvg([l('a', 'a <b>'), l('b', 'second')], true);
  expect(roll).toContain('@keyframes roll');
  expect(roll).toContain('a &lt;b&gt;');
  const still = tickerSvg([l('a', 'first'), l('b', 'second')], false);
  expect(still).not.toContain('@keyframes');
  expect(still).not.toContain('first');
  // A viewBox would scale with a narrow window and show the line above.
  expect(roll).not.toContain('viewBox');
});

test('scope: manager, project root and origin match', () => {
  const s = snapshot(
    {
      boxes: (HUB.boxes as { boxes: never[] }).boxes,
      managers: (HUB.managers as { managers: never[] }).managers,
      approvals: (HUB.approvals as { approvals: never[] }).approvals,
    },
    SESSION,
    { root: ROOT, remote: 'https://github.com/me/proj.git' },
  );
  expect(s.session.map((b) => `${b.name}:${b.status}`)).toEqual(['one:working', 'two:approval']);
  expect(s.project.map((b) => `${b.name}:${b.status}`)).toEqual(['three:idle', 'four:paused']);
  expect(s.other.map((b) => `${b.name}:${b.status}`)).toEqual(['elsewhere:idle', 'six:running']);
  expect(normalizeRemote('ssh://git@github.com/Me/Proj.git')).toBe('github.com/me/proj');
});

test('no boxes in the project: no band', async ($, on) => {
  on('state.get', (_, e, next) =>
    e.key === 'snapshot'
      ? { value: { value: { session: [], project: [], other: [] }, version: 1 } }
      : next(e),
  );
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' });
  expect(await ui.find({ key: 'scope' })).toBeUndefined();
  await ui.unmount();
});

function memoryStore(on: On, seed: Record<string, unknown> = {}) {
  const data = new Map<string, { value: unknown; version: number }>(
    Object.entries(seed).map(([k, v]) => [k, { value: v, version: 1 }]),
  );
  on('store.get', (_, e) => {
    const hit = data.get(e.key);
    return { value: hit?.value, version: hit?.version ?? 0 };
  });
  on('store.set', (_, e) => {
    const cur = data.get(e.key)?.version ?? 0;
    if (e.ifVersion !== undefined && e.ifVersion !== cur) {
      return { value: { isSet: false, version: cur } };
    }
    data.set(e.key, { value: e.value, version: cur + 1 });
    return { value: { isSet: true, version: cur + 1 } };
  });
  return data;
}

const POLL_KEY = 'poll:http://127.0.0.1:8787';
const NOW = Date.parse('2026-11-28T10:05:00Z');
const hubRows = () => ({
  boxes: (HUB.boxes as { boxes: unknown[] }).boxes,
  managers: (HUB.managers as { managers: unknown[] }).managers,
  approvals: (HUB.approvals as { approvals: unknown[] }).approvals,
});

test('sessions share one hub read: a fresh one from another session is used as is', async ($, on) => {
  memoryStore(on, { [POLL_KEY]: { result: { at: NOW - 1_000, ...hubRows() } } });
  const out: Out = { statuses: [], toasts: [], urls: [] };
  await started($, on, out);
  expect(out.urls?.some((u) => u.endsWith('/api/v1/boxes'))).toBe(false);
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' });
  expect(await ui.find({ type: 'Text', text: /1 approval/ })).toBeDefined();
  await ui.unmount();
});

test('sessions share one hub read: the session that reads leaves it for the others', async ($, on) => {
  const store = memoryStore(on, { [POLL_KEY]: { result: { at: NOW - 60_000, ...hubRows() } } });
  const out: Out = { statuses: [], toasts: [], urls: [] };
  await started($, on, out);
  expect(out.urls?.filter((u) => u.endsWith('/api/v1/boxes'))).toHaveLength(1);
  const saved = store.get(POLL_KEY)?.value as { result?: { at: number }; claimedAt?: number };
  expect(saved.result?.at).toBe(NOW);
  expect(saved.claimedAt).toBeUndefined();
});

test('sessions share one hub read: another session claimed it, the last read is shown', async ($, on) => {
  memoryStore(on, {
    [POLL_KEY]: { result: { at: NOW - 6_000, ...hubRows() }, claimedAt: NOW - 2_000 },
  });
  const out: Out = { statuses: [], toasts: [], urls: [] };
  await started($, on, out);
  expect(out.urls?.some((u) => u.endsWith('/api/v1/boxes'))).toBe(false);
});
