import { describe, expect, it } from 'vitest';
import { hubBoxProjectName, type HubApiBox } from '../src/control-plane/hub-api-client.js';
import {
  cmuxEmptyMessage,
  cmuxStatusCell,
  primaryAgent,
  renderCmuxRows,
} from '../src/commands/list.js';

/** Minimal HubApiBox fixture — the compact renderer only reads a few fields. */
function box(p: Partial<HubApiBox>): HubApiBox {
  return {
    id: 'b',
    name: 'b',
    task: 'b',
    provider: 'docker',
    status: 'running',
    branch: '',
    state: 'running',
    ...p,
  };
}

const ESC = '\x1b[';

describe('cmuxStatusCell', () => {
  it('maps each running activity to glyph + agent + label (monochrome)', () => {
    expect(cmuxStatusCell(box({ claudeActivity: 'working' }), false)).toBe('● claude working');
    expect(cmuxStatusCell(box({ claudeActivity: 'idle' }), false)).toBe('○ claude idle');
    expect(cmuxStatusCell(box({ claudeActivity: 'waiting' }), false)).toBe('◐ claude needs input');
    expect(cmuxStatusCell(box({ claudeActivity: 'question' }), false)).toBe('◐ claude needs input');
    expect(cmuxStatusCell(box({ claudeActivity: 'end-plan' }), false)).toBe('◐ claude plan ready');
    expect(cmuxStatusCell(box({ claudeActivity: 'error' }), false)).toBe('✖ claude error');
  });

  it('shows just the glyph + agent when activity is unknown (no label)', () => {
    expect(cmuxStatusCell(box({ claudeActivity: 'unknown' }), false)).toBe('○ claude');
  });

  it('renders the container state for a non-running box', () => {
    expect(cmuxStatusCell(box({ state: 'paused' }), false)).toBe('[paused]');
    expect(cmuxStatusCell(box({ state: 'stopped' }), false)).toBe('[stopped]');
  });

  it('renders the lifecycle status for a synthetic job box (no provider state)', () => {
    // A `job:` box carries no `state` — only a `creating`/`error` status. Show
    // the bracketed status rather than a live-agent glyph it doesn't have.
    expect(cmuxStatusCell(box({ state: undefined, status: 'creating' }), false)).toBe('[creating]');
    expect(cmuxStatusCell(box({ state: undefined, status: 'error' }), false)).toBe('[error]');
  });

  it('shows the agent for a running box with no host-only state (plane view)', () => {
    // The read-only Postgres/plane topology carries `status: 'running'` but no
    // raw provider `state`. The effective state is still running, so it renders
    // the agent glyph — not `[running]` in the agent slot.
    expect(
      cmuxStatusCell(
        box({ state: undefined, status: 'running', claudeActivity: 'working' }),
        false,
      ),
    ).toBe('● claude working');
    expect(cmuxStatusCell(box({ state: undefined, status: 'running' }), false)).toBe('○ claude');
  });

  it('emits no ANSI when color is false, and wraps in SGR when true', () => {
    expect(cmuxStatusCell(box({ claudeActivity: 'working' }), false)).not.toContain(ESC);
    const colored = cmuxStatusCell(box({ claudeActivity: 'working' }), true);
    expect(colored).toContain('38;5;39'); // blue
    expect(colored).toContain('● claude working');
  });
});

describe('primaryAgent', () => {
  it('prefers claude when it has real activity', () => {
    expect(primaryAgent(box({ claudeActivity: 'working' })).agent).toBe('claude');
  });

  it('falls through to codex when claude is unknown and codex has a session title', () => {
    const b = box({ claudeActivity: 'unknown', codexSessionTitle: 'fixing tests' });
    expect(primaryAgent(b).agent).toBe('codex');
  });

  it('falls through to opencode when neither claude nor codex is active', () => {
    const b = box({ claudeActivity: 'unknown', opencodeSessionTitle: 'refactor' });
    expect(primaryAgent(b).agent).toBe('opencode');
  });
});

describe('renderCmuxRows', () => {
  it('emits a project header then two lines per box (name with index, status)', () => {
    const rows = renderCmuxRows(
      [
        box({
          name: 'api',
          projectIndex: 1,
          projectRoot: '/Users/me/api',
          claudeActivity: 'working',
        }),
      ],
      false,
      40,
    );
    expect(rows.split('\n')).toEqual(['── api ──', '1 api', '  ● claude working']);
  });

  it('groups boxes by project with a blank line between groups', () => {
    const rows = renderCmuxRows(
      [
        box({
          name: 'a1',
          projectIndex: 1,
          projectRoot: '/Users/me/alpha',
          claudeActivity: 'idle',
        }),
        box({
          name: 'a2',
          projectIndex: 2,
          projectRoot: '/Users/me/alpha',
          claudeActivity: 'idle',
        }),
        box({ name: 'b1', projectIndex: 1, projectRoot: '/Users/me/beta', state: 'paused' }),
      ],
      false,
      40,
    );
    expect(rows.split('\n')).toEqual([
      '── alpha ──',
      '1 a1',
      '  ○ claude idle',
      '2 a2',
      '  ○ claude idle',
      '',
      '── beta ──',
      '1 b1',
      '  [paused]',
    ]);
  });

  it('groups by project id under the name the hub sent', () => {
    const hubBox = (name: string, n: number) =>
      box({
        name,
        projectId: 'p1',
        projectName: 'o/r',
        projectRoot: `/tmp/agentbox-hub-worker-${String(n)}`,
        state: 'paused',
      });
    expect(renderCmuxRows([hubBox('a', 1), hubBox('b', 2)], false, 40).split('\n')).toEqual([
      '── o/r ──',
      'a',
      '  [paused]',
      'b',
      '  [paused]',
    ]);
  });

  it('tail-truncates a long name to the panel width, keeping the suffix', () => {
    const rows = renderCmuxRows(
      [
        box({
          name: 'agentbox-test-repo-gh-bc322f148',
          projectIndex: 2,
          projectRoot: '/Users/me/repo',
          state: 'paused',
        }),
      ],
      false,
      12,
    );
    const [, nameLine, statusLine] = rows.split('\n'); // [0] is the header
    expect(nameLine).toBe('2 …bc322f148'); // "2 " prefix + 10-col tail-kept name
    expect(nameLine!.length).toBe(12);
    expect(statusLine).toBe('  [paused]');
  });

  it('labels boxes with no project root as "other"', () => {
    const rows = renderCmuxRows([box({ name: 'solo', claudeActivity: 'idle' })], false, 40);
    expect(rows.split('\n')[0]).toBe('── other ──');
    expect(rows.split('\n')[1]).toBe('solo'); // no index prefix
  });

  it('wraps box names in an agentbox://web OSC 8 hyperlink keyed on the box id (Herdr)', () => {
    const rows = renderCmuxRows(
      [
        box({
          name: 'api',
          id: 'b084ed411',
          projectIndex: 1,
          projectRoot: '/Users/me/api',
          claudeActivity: 'idle',
        }),
      ],
      false,
      40,
      true,
    );
    const nameLine = rows.split('\n')[1]!;
    // OSC 8: ESC ]8;;<url> ST <label> ESC ]8;; ST — URL uses the unique id, label the name
    expect(nameLine).toContain('\x1b]8;;agentbox://web/b084ed411\x1b\\');
    expect(nameLine).toContain('api');
    expect(nameLine.startsWith('1 ')).toBe(true);
  });

  it('does not hyperlink names by default (cmux)', () => {
    const rows = renderCmuxRows([box({ name: 'api', claudeActivity: 'idle' })], false, 40);
    expect(rows).not.toContain('agentbox://');
  });
});

describe('hubBoxProjectName against a hub that sends none', () => {
  const originUrl = 'https://github.com/o/r.git';
  it('takes the folder, or the repo for a worker clone and an adopted box', () => {
    expect(hubBoxProjectName(box({ projectRoot: '/u/app', originUrl }))).toBe('app');
    expect(hubBoxProjectName(box({ projectRoot: '/tmp/agentbox-hub-worker-1', originUrl }))).toBe(
      'o/r',
    );
    expect(hubBoxProjectName(box({ provider: 'e2b', projectRoot: '/workspace', originUrl }))).toBe(
      'o/r',
    );
    expect(hubBoxProjectName(box({ projectRoot: '/workspace', originUrl }))).toBe('workspace');
    expect(hubBoxProjectName(box({}))).toBeUndefined();
  });

  it('keeps two adopted repos apart although they share a project id', () => {
    const adopted = (repo: string) =>
      box({
        provider: 'e2b',
        projectId: 'hash-of-/workspace',
        projectRoot: '/workspace',
        originUrl: `https://github.com/o/${repo}`,
      });
    const rows = renderCmuxRows([adopted('a'), adopted('b')], false, 40);
    expect(rows.split('\n').filter((l) => l.startsWith('──'))).toEqual(['── o/a ──', '── o/b ──']);
  });
});

describe('cmuxEmptyMessage', () => {
  it('nudges toward create (the panel is always global)', () => {
    expect(cmuxEmptyMessage()).toBe('no boxes · agentbox create');
  });
});
