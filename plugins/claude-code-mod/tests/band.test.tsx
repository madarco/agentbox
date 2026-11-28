import { expect, test } from 'claude-code/testing';
import type { On } from 'claude-code';

import { normalizeRemote, snapshot, statusLine } from '../hooks/scope';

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
      { id: 'b3', name: 'three', state: 'running', originUrl: 'git@github.com:me/proj.git' },
      { id: 'b4', name: 'four', state: 'paused', projectRoot: ROOT },
      { id: 'b5', name: 'elsewhere', state: 'running', projectRoot: '/other' },
    ],
  },
  managers: { managers: [{ id: 'm1', sessionId: SESSION, boxIds: ['b1', 'b2'] }] },
  approvals: { approvals: [{ id: 'a1', boxId: 'b2', message: 'push to origin?' }] },
};

const BAND = {
  plugin: 'agentbox',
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
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(HUB[path]) } };
  });
  on('session.id', () => ({ value: SESSION }));
  on('session.repo', () => ({
    value: { root: ROOT, remote: 'https://github.com/me/proj', internal: false, name: null },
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
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true });

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface });
    expect((await ui.find({ type: 'Text', text: /this session:/ }))?.text).toContain('1 approval');
    expect((await ui.find({ type: 'Text', text: /project:/ }))?.text).toContain('1 paused');
    await ui.unmount();
  }
  expect(toasts).toEqual(['Box two needs approval: push to origin?']);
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
