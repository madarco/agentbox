import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';

// The plugin and extension are plain .js files baked into the box image and
// loaded by opencode / pi, so they are imported by URL rather than as modules
// of this package.
const scripts = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');

interface Report {
  state: string;
  sessionId?: string | null;
  session?: { id: string; file: string } | null;
}
type Tracker = { handle: (...args: unknown[]) => Report | null };

async function loadOpencodeTracker(): Promise<Tracker> {
  const mod = (await import(pathToFileURL(join(scripts, 'opencode-agentbox-plugin.js')).href)) as {
    AgentboxStatePlugin: { createTracker: () => Tracker };
  };
  return mod.AgentboxStatePlugin.createTracker();
}

async function loadPiTracker(): Promise<Tracker> {
  const mod = (await import(pathToFileURL(join(scripts, 'pi-agentbox-extension.js')).href)) as {
    default: { createTracker: () => Tracker };
  };
  return mod.default.createTracker();
}

const ev = (type: string, properties: Record<string, unknown> = {}) => ({ type, properties });
const status = (sessionID: string, type: string) =>
  ev('session.status', { sessionID, status: { type } });

function states(t: Tracker, events: unknown[]): (string | null)[] {
  return events.map((e) => t.handle(e)?.state ?? null);
}

describe('opencode plugin tracker', () => {
  it('only exports the plugin (opencode calls every export as a plugin)', async () => {
    const mod = (await import(
      pathToFileURL(join(scripts, 'opencode-agentbox-plugin.js')).href
    )) as Record<string, unknown>;
    expect(Object.keys(mod)).toEqual(['AgentboxStatePlugin']);
  });

  it('reads busy for the whole turn, tool calls included, and idle at the end', async () => {
    const t = await loadOpencodeTracker();
    expect(
      states(t, [
        ev('session.created', { info: { id: 'ses_root' } }),
        status('ses_root', 'busy'),
        ev('message.part.delta', { sessionID: 'ses_root' }),
        status('ses_root', 'busy'),
        ev('session.idle', { sessionID: 'ses_root' }),
      ]),
    ).toEqual(['idle', 'working', null, null, 'idle']);
  });

  it('names the root session that went busy', async () => {
    const t = await loadOpencodeTracker();
    t.handle(ev('session.created', { info: { id: 'ses_a' } }));
    expect(t.handle(status('ses_a', 'busy'))).toEqual({ state: 'working', sessionId: 'ses_a' });
    t.handle(ev('session.idle', { sessionID: 'ses_a' }));
    expect(t.handle(status('ses_b', 'busy'))).toEqual({ state: 'working', sessionId: 'ses_b' });
  });

  it('ignores a subagent session (parentID) so the parent stays working', async () => {
    const t = await loadOpencodeTracker();
    t.handle(status('ses_root', 'busy'));
    expect(
      states(t, [
        ev('session.created', { info: { id: 'ses_child', parentID: 'ses_root' } }),
        status('ses_child', 'busy'),
        ev('session.idle', { sessionID: 'ses_child' }),
        status('ses_child', 'idle'),
      ]),
    ).toEqual([null, null, null, null]);
    expect(t.handle(ev('session.idle', { sessionID: 'ses_root' }))?.state).toBe('idle');
  });

  it('keeps error sticky over the session.idle that follows it, until the next busy', async () => {
    const t = await loadOpencodeTracker();
    expect(
      states(t, [
        status('ses_root', 'busy'),
        ev('session.error', { sessionID: 'ses_root', error: { name: 'UnknownError' } }),
        ev('session.idle', { sessionID: 'ses_root' }),
        status('ses_root', 'idle'),
        status('ses_root', 'busy'),
      ]),
    ).toEqual(['working', 'error', null, null, 'working']);
  });

  it('waits on an unanswered permission, from any session, until it is replied', async () => {
    const t = await loadOpencodeTracker();
    t.handle(status('ses_root', 'busy'));
    expect(
      states(t, [
        ev('permission.asked', { id: 'per_1', sessionID: 'ses_child' }),
        ev('permission.replied', { sessionID: 'ses_child', requestID: 'per_1', reply: 'once' }),
      ]),
    ).toEqual(['waiting', 'working']);
  });

  it('an Esc interrupt (MessageAbortedError) is not an error: the idle that follows wins', async () => {
    const t = await loadOpencodeTracker();
    expect(
      states(t, [
        status('ses_root', 'busy'),
        ev('session.error', { sessionID: 'ses_root', error: { name: 'MessageAbortedError' } }),
        ev('session.idle', { sessionID: 'ses_root' }),
      ]),
    ).toEqual(['working', null, 'idle']);
  });

  it('drops a permission nobody will answer when the root goes idle or errors', async () => {
    const t = await loadOpencodeTracker();
    t.handle(status('ses_root', 'busy'));
    t.handle(ev('permission.asked', { id: 'per_1', sessionID: 'ses_child' }));
    expect(t.handle(ev('session.idle', { sessionID: 'ses_root' }))?.state).toBe('idle');
    // The stale permission no longer holds the next turn at waiting.
    t.handle(status('ses_root', 'busy'));
    expect(t.handle(ev('permission.replied', { requestID: 'per_other' }))).toBe(null);

    t.handle(ev('permission.asked', { id: 'per_2', sessionID: 'ses_root' }));
    expect(
      t.handle(ev('session.error', { sessionID: 'ses_root', error: { name: 'APIError' } }))?.state,
    ).toBe('error');
    t.handle(status('ses_root', 'busy'));
    expect(t.handle(ev('session.idle', { sessionID: 'ses_root' }))?.state).toBe('idle');
  });

  it('falls back to message.part.delta only on an opencode without session.status', async () => {
    const old = await loadOpencodeTracker();
    expect(old.handle(ev('message.part.delta', { sessionID: 's1' }))?.state).toBe('working');
    const cur = await loadOpencodeTracker();
    cur.handle(status('s1', 'idle'));
    expect(cur.handle(ev('message.part.delta', { sessionID: 's1' }))).toBe(null);
  });
});

describe('pi extension tracker', () => {
  const s1 = { id: 'sess-1', file: '/home/vscode/.pi/agent/sessions/a.jsonl' };
  const s2 = { id: 'sess-2', file: '/home/vscode/.pi/agent/sessions/b.jsonl' };

  it('only has a default export', async () => {
    const mod = (await import(
      pathToFileURL(join(scripts, 'pi-agentbox-extension.js')).href
    )) as Record<string, unknown>;
    expect(Object.keys(mod)).toEqual(['default']);
  });

  const ok = { message: { role: 'assistant', stopReason: 'stop' } };
  const failed = { message: { role: 'assistant', stopReason: 'error' } };

  it('goes idle on agent_settled, not agent_end, once this pi has shown it emits settle', async () => {
    const t = await loadPiTracker();
    const run = (name: string, event: unknown = {}) => t.handle(name, event, s1)?.state ?? null;
    run('session_start');
    run('agent_start');
    run('agent_settled', { aborted: false }); // pi has agent_settled
    expect([
      run('agent_start'),
      run('tool_execution_start'),
      run('message_end', ok),
      run('agent_end'),
      run('agent_settled', { aborted: false }),
    ]).toEqual(['working', null, null, null, 'idle']);
  });

  it('an older pi with no agent_settled still goes idle on agent_end', async () => {
    const t = await loadPiTracker();
    const run = (name: string, event: unknown = {}) => t.handle(name, event, s1)?.state ?? null;
    run('session_start');
    expect([run('agent_start'), run('message_end', ok), run('agent_end')]).toEqual([
      'working',
      null,
      'idle',
    ]);
    // ...and a failed last message never reads `error` on that path (it may be retried).
    run('agent_start');
    run('message_end', failed);
    expect(run('agent_end')).toBe('idle');
  });

  it('waits on a ui prompt', async () => {
    const t = await loadPiTracker();
    t.handle('agent_start', {}, s1);
    expect(t.handle('ui_prompt_start', {}, s1)?.state).toBe('waiting');
    expect(t.handle('ui_prompt_end', {}, s1)?.state).toBe('working');
  });

  it('reports error only when the failure is still standing when the run settles', async () => {
    const t = await loadPiTracker();
    t.handle('agent_start', {}, s1);
    // The failed request is retried after a backoff: still working, so the -i
    // stay-up probe sees no error in between.
    expect(t.handle('message_end', failed, s1)).toBe(null);
    expect(t.handle('agent_end', {}, s1)?.state).toBe('idle'); // first run: no settle seen yet
    expect(t.handle('message_end', failed, s1)?.state).toBe('working');
    expect(t.handle('agent_settled', { aborted: false }, s1)?.state).toBe('error');
    expect(t.handle('agent_start', {}, s1)?.state).toBe('working');
  });

  it('a retry that works ends idle, and an aborted run is not an error', async () => {
    const t = await loadPiTracker();
    t.handle('agent_start', {}, s1);
    t.handle('agent_settled', { aborted: false }, s1);
    t.handle('agent_start', {}, s1);
    t.handle('message_end', failed, s1);
    t.handle('message_end', ok, s1);
    expect(t.handle('agent_settled', { aborted: false }, s1)?.state).toBe('idle');
    t.handle('agent_start', {}, s1);
    t.handle('message_end', failed, s1);
    expect(t.handle('agent_settled', { aborted: true }, s1)?.state).toBe('idle');
  });

  it('carries the session, and reports a session switch even when the state is unchanged', async () => {
    const t = await loadPiTracker();
    expect(t.handle('session_start', {}, s1)).toEqual({ state: 'idle', session: s1 });
    expect(t.handle('session_start', { reason: 'new' }, s2)).toEqual({
      state: 'idle',
      session: s2,
    });
  });
});

describe('antigravity title command', () => {
  interface AgyReport {
    state: string;
    session: { id: string; file: string } | null;
    capture: boolean;
    key: string;
  }
  type AgyScript = {
    reportFor: (
      payload: unknown,
      last: string,
      agyPid: string,
      home: string,
      failed?: (file: string) => boolean,
    ) => AgyReport | null;
    titleOf: (payload: unknown) => string;
    turnFailed: (file: string) => boolean;
    turnFailedIn: (text: string) => boolean;
    send: (
      r: AgyReport,
      done: (ok: boolean) => void,
      opts: { bin: string; timeoutMs: number },
    ) => void;
  };
  const load = (): AgyScript =>
    createRequire(import.meta.url)(join(scripts, 'antigravity-agentbox-state.cjs')) as AgyScript;
  const ID = '1ef62ee7-533d-4027-9642-1b8afad1fdb4';

  /** Replays payloads through the dedupe the script keeps in its file. */
  function run(payloads: Record<string, unknown>[], pid = '42'): (string | null)[] {
    const { reportFor } = load();
    let last = '';
    return payloads.map((p) => {
      const r = reportFor(p, last, pid, '/home/vscode');
      if (r) last = r.key;
      return r?.state ?? null;
    });
  }

  it('maps a turn with an approval: working, waiting, working, idle', () => {
    const s = { session_id: ID };
    expect(
      run([
        { agent_state: 'authenticating' },
        { agent_state: 'idle' },
        { agent_state: 'idle' },
        { agent_state: 'working', ...s },
        { agent_state: 'working', ...s },
        { agent_state: 'tool_use', tool_confirmation_pending: false, ...s },
        { agent_state: 'tool_use', tool_confirmation_pending: true, ...s },
        { agent_state: 'tool_use', tool_confirmation_pending: true, ...s },
        { agent_state: 'working', ...s },
        { agent_state: 'idle', ...s },
      ]),
    ).toEqual([null, 'idle', null, 'working', null, null, 'waiting', null, 'working', 'idle']);
  });

  it("appends each new generated title to the session's sidecar, once", async () => {
    const { recordTitle, titleFileOf } = createRequire(import.meta.url)(
      join(scripts, 'antigravity-agentbox-state.cjs'),
    ) as {
      recordTitle: (s: { id: string; file: string }, t: string, now?: Date) => boolean;
      titleFileOf: (file: string) => string;
    };
    const dir = await mkdtemp(join(tmpdir(), 'agy-title-'));
    const file = join(dir, 'brain', ID, '.system_generated', 'logs', 'transcript.jsonl');
    const session = { id: ID, file };
    // No transcript yet: nothing is written into agy's dir.
    expect(recordTitle(session, 'First', new Date(0))).toBe(false);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, '');
    expect(recordTitle(session, 'First', new Date(0))).toBe(true);
    expect(recordTitle(session, 'First', new Date(1))).toBe(false);
    expect(recordTitle(session, 'Second', new Date(2))).toBe(true);
    const side = titleFileOf(file);
    expect(side).toBe(join(dir, 'brain', ID, '.system_generated', 'agentbox-title.jsonl'));
    expect(
      (await readFile(side, 'utf8'))
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { title: string }),
    ).toEqual([
      { type: 'AGENTBOX_TITLE', title: 'First', created_at: '1970-01-01T00:00:00.000Z' },
      { type: 'AGENTBOX_TITLE', title: 'Second', created_at: '1970-01-01T00:00:00.002Z' },
    ]);
  });

  it('derives the transcript from the session id, not the payload path', () => {
    const r = load().reportFor(
      {
        agent_state: 'working',
        session_id: ID,
        transcript_path: `/home/vscode/.gemini/antigravity/brain/${ID}/.system_generated/logs/transcript.jsonl`,
      },
      '',
      '42',
      '/home/vscode',
    );
    expect(r?.session).toEqual({
      id: ID,
      file: `/home/vscode/.gemini/antigravity-cli/brain/${ID}/.system_generated/logs/transcript.jsonl`,
    });
  });

  it('reads `error` when the turn ended on API errors (shapes measured on 1.6.0)', async () => {
    const { reportFor, turnFailed, turnFailedIn } = load();
    const line = (o: Record<string, unknown>): string => JSON.stringify(o);
    const prompt = line({ step_index: 0, type: 'USER_INPUT', content: 'say hi' });
    const attempt = (n: number): string =>
      line({ step_index: n, type: 'ERROR_MESSAGE', error: `API error (attempt ${String(n)}): x` });
    const reply = line({ step_index: 9, type: 'PLANNER_RESPONSE', content: 'hi' });
    const tool = line({ step_index: 10, type: 'GENERIC' });
    // agy gave up after 8 attempts; an Esc during them leaves an earlier one last.
    expect(turnFailedIn(['', prompt, attempt(1), attempt(8), ''].join('\n'))).toBe(true);
    expect(turnFailedIn(['', prompt, attempt(1), attempt(3), ''].join('\n'))).toBe(false);
    expect(
      turnFailedIn(['', prompt, line({ type: 'ERROR_MESSAGE', error: 'boom' }), ''].join('\n')),
    ).toBe(true);
    // A retry that worked, a normal turn, a non-retryable error (no line at all).
    expect(turnFailedIn(['', prompt, attempt(1), reply, tool, ''].join('\n'))).toBe(false);
    expect(turnFailedIn(['', prompt, reply, ''].join('\n'))).toBe(false);
    expect(turnFailedIn(['', attempt(1), prompt, ''].join('\n'))).toBe(false);

    const dir = await mkdtemp(join(tmpdir(), 'agy-fail-'));
    try {
      const file = join(dir, 'transcript.jsonl');
      await writeFile(file, [prompt, attempt(1), attempt(8), ''].join('\n'));
      expect(turnFailed(file)).toBe(true);
      expect(turnFailed(join(dir, 'missing.jsonl'))).toBe(false);
      const failed = (): boolean => true;
      expect(
        reportFor({ agent_state: 'idle', session_id: ID }, '', '42', '/h', failed)?.state,
      ).toBe('error');
      // Only an idle turns into error.
      expect(
        reportFor({ agent_state: 'working', session_id: ID }, '', '42', '/h', failed)?.state,
      ).toBe('working');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports again after agy restarts, and on a new conversation', () => {
    const { reportFor } = load();
    const first = reportFor({ agent_state: 'idle', session_id: ID }, '', '42', '/h');
    expect(reportFor({ agent_state: 'idle', session_id: ID }, first!.key, '43', '/h')?.state).toBe(
      'idle',
    );
    const other = 'aaaaaaaa-0000-0000-0000-000000000000';
    expect(
      reportFor({ agent_state: 'idle', session_id: other }, first!.key, '42', '/h')?.state,
    ).toBe('idle');
  });

  it('ignores a junk session id and still titles the pane', () => {
    const { reportFor, titleOf } = load();
    expect(
      reportFor({ agent_state: 'idle', session_id: '../x' }, '', '1', '/h')?.session,
    ).toBeNull();
    expect(titleOf({ conversation_title: ' Run ls ' })).toBe('Run ls');
    expect(titleOf(null)).toBe('Antigravity');
  });

  it('blanks control characters in the model-written title and caps it', () => {
    const { titleOf } = load();
    expect(titleOf({ conversation_title: 'a\u001b]0;evil\u0007b\u009bc' })).toBe('a ]0;evil b c');
    expect(titleOf({ conversation_title: '\u001b\u0007' })).toBe('Antigravity');
    expect(titleOf({ conversation_title: 'x'.repeat(500) })).toHaveLength(200);
  });

  it('captures the session on every report that has one', () => {
    const { reportFor } = load();
    const s = { session_id: ID };
    const a = reportFor({ agent_state: 'working', ...s }, '', '42', '/h')!;
    expect(a.capture).toBe(true);
    expect(reportFor({ agent_state: 'idle', ...s }, a.key, '42', '/h')!.capture).toBe(true);
    expect(reportFor({ agent_state: 'idle' }, '', '42', '/h')!.capture).toBe(false);
  });

  describe('delivery', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'agy-ctl-'));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    /** A fake agentbox-ctl: logs its argv, then runs `body`. */
    function fakeCtl(body: string): string {
      const bin = join(dir, 'ctl');
      writeFileSync(bin, `#!/bin/sh\necho "$*" >> ${join(dir, 'calls')}\n${body}\n`);
      chmodSync(bin, 0o755);
      return bin;
    }
    const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
    const report = { state: 'idle', session: null, capture: false, key: 'k' };
    const sendWith = (bin: string, timeoutMs = 3000) =>
      new Promise<boolean>((resolve) => {
        load().send(report, resolve, { bin, timeoutMs });
      });

    it('asks for an ack and counts exit 0 as delivered', async () => {
      expect(await sendWith(fakeCtl('exit 0'))).toBe(true);
      expect(calls()).toEqual(['agent-state antigravity idle --ack']);
    });

    it('retries later when the daemon did not take it (exit 75)', async () => {
      expect(await sendWith(fakeCtl('exit 75'))).toBe(false);
      expect(calls()).toHaveLength(1);
    });

    it('falls back to no --ack on a ctl too old to know it', async () => {
      const bin = fakeCtl('case "$*" in *--ack*) exit 1;; esac; exit 0');
      expect(await sendWith(bin)).toBe(true);
      expect(calls()).toEqual([
        'agent-state antigravity idle --ack',
        'agent-state antigravity idle',
      ]);
    });

    it('kills a ctl that outlives the timeout, so it cannot deliver late', async () => {
      const marker = join(dir, 'late');
      const bin = fakeCtl(`sleep 1; touch ${marker}`);
      expect(await sendWith(bin, 200)).toBe(false);
      await new Promise((r) => setTimeout(r, 1300));
      expect(existsSync(marker)).toBe(false);
    });
  });
});
