import { expect, test } from 'claude-code/testing';
import type { On } from 'claude-code';

import { eventLines, findWorkspace, relevant } from '../hooks/activity';
import { normalizeRemote, snapshot, statusLine } from '../hooks/scope';
import { tickerSvg, tickerWidth } from '../hooks/ticker';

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
        id: 'b3',
        name: 'three',
        state: 'running',
        originUrl: 'git@github.com:me/proj.git',
      },
      { id: 'b4', name: 'four', state: 'paused', projectRoot: ROOT },
      { id: 'b5', name: 'elsewhere', state: 'running', projectRoot: '/other' },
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

const BAND = {
  plugin: 'agentbox-status',
  component: 'AbovePrompt',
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

function engine(on: On, toasts: string[]) {
  on('env.get', () => ({ value: '/Users/me' }));
  on('fs.read', () => ({ value: 'tok\n' }));
  on('http.fetch', (_, e) => {
    const path = String(e.url).split('/api/v1/')[1] ?? '';
    return {
      value: {
        status: 200,
        ok: true,
        headers: {},
        text: JSON.stringify(HUB[path]),
      },
    };
  });
  on('session.id', () => ({ value: SESSION }));
  on('clock.now', () => ({ value: Date.parse('2026-11-28T10:05:00Z') }));
  on('ui.status', () => ({ value: undefined }));
  on('session.repo', () => ({
    value: {
      root: ROOT,
      remote: 'https://github.com/me/proj',
      internal: false,
      name: null,
    },
  }));
  on('ui.toast', (_, e) => {
    toasts.push(String(e.text));
    return { value: undefined };
  });
  on('session.start', (_, e) => ({ cwd: e.cwd }));
}

test('the band counts session and project boxes, on terminal and desktop', async ($, on) => {
  const toasts: string[] = [];
  engine(on, toasts);
  await $.session.start({
    cwd: ROOT,
    surface: 'terminal',
    isInteractive: true,
  });

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface });
    expect(await ui.find({ type: 'Text', text: /1 approval/ })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: /1 paused/ })).toBeUndefined();
    expect((await ui.find({ type: 'Text', text: /^2m$/ }))?.text).toBe('2m');
    await ui.unmount();
  }
  expect(toasts).toEqual(['Box two needs approval: push to origin?']);

  const term = await $.ui.mount({ ...BAND, surface: 'terminal' });
  expect((await term.find({ type: 'Text', text: /PR #7 merged/ }))?.text).toContain('one');
  await term.unmount();

  const desk = await $.ui.mount({ ...BAND, surface: 'desktop' });
  // A first look draws the newest event still, as text: the icon is the one Svg.
  expect((await desk.findAll({ type: 'Svg' })).length).toBe(1);
  expect(await desk.find({ type: 'Text', text: /^PR #7 merged$/ })).toBeDefined();
  await desk.unmount();
});

test('the scope switch cycles session, project, all', async ($, on) => {
  engine(on, []);
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true });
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
  expect(lines.map((l) => l.text)).toEqual(['PR #7 merged · one', 'Pushed +12 -3 · one']);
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
    'PR #8 opened · bench1',
    'PR #9 merged · gone-box',
    'PR #10 opened · feat/host',
    'Pushed · gone-box',
  ]);
});

test('ticker: a roll animates, a still line does not', () => {
  const l = (id: string, title: string) => ({
    id,
    kind: 'push' as const,
    title,
    detail: 'box',
    text: `${title} · box`,
    at: '2026-11-28T10:00:00Z',
  });
  const roll = tickerSvg([l('a', 'a <b>'), l('b', 'second')], true);
  expect(roll).toContain('@keyframes roll');
  expect(roll).toContain('a &lt;b&gt;');
  expect(roll).toContain(`width="${tickerWidth([l('a', 'a <b>'), l('b', 'second')])}"`);
  const still = tickerSvg([l('a', 'first'), l('b', 'second')], false);
  expect(still).not.toContain('@keyframes');
  expect(still).not.toContain('first');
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
  expect(statusLine(s)).toBe('boxes 4 · 1 working · 1 approval');
  expect(normalizeRemote('ssh://git@github.com/Me/Proj.git')).toBe('github.com/me/proj');
});

test('a snapshot an earlier version stored still draws', async ($, on) => {
  on('state.get', (_, e, next) =>
    e.key === 'snapshot'
      ? {
          value: {
            value: {
              session: [],
              project: [{ id: 'b3', name: 'three', status: 'idle' }],
              approvals: 0,
            },
            version: 1,
          },
        }
      : next(e),
  );
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' });
  expect((await ui.find({ type: 'Text', text: /idle/ }))?.text).toContain('1 idle');
  await ui.unmount();
});
