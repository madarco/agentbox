import { expect, test } from 'claude-code/testing';
import type { On } from 'claude-code';
import type { Engine } from 'claude-code/testing';

import { normalizeRemote, snapshot } from '../hooks/scope';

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
};

type Out = {
  statuses: Array<string | undefined>;
  toasts: string[];
  opened?: string[];
  ran?: string[][];
};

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
    const path = String(e.url).split('/api/v1/')[1] ?? '';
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
  on('command.register', (_, e) => ({ value: { command: e.name } }));
  on('process.run', (_, e) => {
    out.ran?.push([...(e.argv as string[])]);
    return {
      value: {
        exitCode: 0,
        stdout: '',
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
  const out: Out = { statuses: [], toasts: [] };
  await started($, on, out);
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface });
    expect(await ui.find({ type: 'Text', text: /1 approval/ })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: /1 paused/ })).toBeUndefined();
    await ui.unmount();
  }
  expect(out.toasts).toEqual(['Box two needs approval: push to origin?']);
  // Only the clearing of an earlier version's status entry.
  expect(out.statuses).toEqual([undefined]);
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
  expect(out.ran).toEqual([['open', 'http://127.0.0.1:8787/boxes/b4']]);
  await ui.unmount();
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
