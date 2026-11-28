import { expect, test } from 'claude-code/testing';
import type { On } from 'claude-code';
import type { Engine } from 'claude-code/testing';

import { normalizeRemote, snapshot, statusLine } from '../hooks/scope';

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

const HINT = {
  plugin: 'agentbox-status',
  component: 'PromptHint',
  requestId: 'hint',
  props: { isDraft: false, isWorking: false, hint: '? for shortcuts' },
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

test('the status entry counts the project boxes and toasts an approval once', async ($, on) => {
  const out = { statuses: [] as Array<string | undefined>, toasts: [] as string[] };
  engine(on, out);
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true });
  // The first poll runs off session.start without being awaited.
  await new Promise<void>((r) => timer(r, 20));

  expect(out.statuses.at(-1)).toBe('▣ 1 approval, 1 working, 1 idle, 1 paused');
  expect(out.toasts).toEqual(['Box two needs approval: push to origin?']);
});

test('the footer count opens the menu on desktop, and stays text on the terminal', async ($, on) => {
  const out: Out = { statuses: [], toasts: [], opened: [] };
  await started($, on, out);

  const desk = await $.ui.mount({ ...HINT, surface: 'desktop' });
  await desk.press({ key: 'agentbox' });
  expect(out.opened).toEqual(['agentbox-boxes']);
  await desk.unmount();

  const term = await $.ui.mount({ ...HINT, surface: 'terminal' });
  expect(await term.find({ key: 'agentbox' })).toBeUndefined();
  await term.unmount();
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

test('no boxes in the project: no status entry', () => {
  expect(statusLine({ session: [], project: [] })).toBeUndefined();
});
