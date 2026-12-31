import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { AGENT_SYNC_SPECS } from '@agentbox/sandbox-core';
import { normalizeAgentStatus, LEGACY_AGENT_STATUS_KEYS } from '@agentbox/core';
import { BAKED_AGENT_SESSIONS, StatusReporter } from '../src/status-reporter.js';
import type { BoxStatus } from '../src/types.js';

// `vi.mock` is hoisted above every const in the module, so the fake tmux state
// has to be hoisted with it.
const { RUNNING, TITLES, PROBE_FAILS, IDS, HOLD, PANES } = vi.hoisted(() => ({
  /** Pane text per session, for the Remote Control link. */
  PANES: new Map<string, string>(),
  RUNNING: new Set<string>(),
  TITLES: new Map<string, string>(),
  PROBE_FAILS: new Set<string>(),
  /** tmux session ids (`$N`) of running sessions; a renamed one is found by id only. */
  IDS: new Map<string, string>(),
  /** When set, the next probe answers only once this resolves (a slow tmux). */
  HOLD: { next: null as Promise<void> | null },
}));

vi.mock('../src/tmux.js', () => ({
  capturePane: (target: string) => Promise.resolve(PANES.get(target) ?? null),
  probeAgentSession: async (sessionName: string, knownId?: string) => {
    const hold = HOLD.next;
    HOLD.next = null;
    // The answer is what tmux saw when asked, delivered after the hold.
    const byId =
      !RUNNING.has(sessionName) && knownId ? [...IDS].find(([, id]) => id === knownId) : undefined;
    const name = byId ? byId[0] : sessionName;
    const answer = {
      running: RUNNING.has(name) && !PROBE_FAILS.has(sessionName),
      ...(PROBE_FAILS.has(sessionName) ? { probeFailed: true } : {}),
      sessionName,
      startedAt: null,
      // A failed probe learns no title, as the real one.
      title: PROBE_FAILS.has(sessionName) ? null : (TITLES.get(name) ?? null),
      ...(RUNNING.has(name) && IDS.has(name) ? { tmuxSessionId: IDS.get(name) } : {}),
    };
    if (hold) await hold;
    return answer;
  },
}));

interface Posted {
  type: string;
  payload: unknown;
}

function makeReporter(sessions?: { agent: string; sessionName: string }[]): {
  reporter: StatusReporter;
  posted: Posted[];
} {
  const posted: Posted[] = [];
  const sup = Object.assign(new EventEmitter(), {
    list: () => [],
    listTasks: () => [],
    serviceProbePorts: () => new Map<string, number>(),
    probedServices: () => new Set<string>(),
    serviceExposes: () => new Map<string, { port: number; as: number }>(),
    webProxyState: () => ({ port: 80, target: null }),
  });
  type Opts = ConstructorParameters<typeof StatusReporter>[0];
  const reporter = new StatusReporter({
    supervisor: sup as unknown as Opts['supervisor'],
    relay: {
      enabled: true,
      post: (type: string, payload: unknown) => {
        posted.push({ type, payload });
        return Promise.resolve({ ok: true, status: 202 });
      },
    } as unknown as Opts['relay'],
    boxId: 'b1',
    ...(sessions ? { sessions } : {}),
    debounceMs: 0,
    periodicMs: 60_000,
  });
  return { reporter, posted };
}

async function latest(reporter: StatusReporter, posted: Posted[]): Promise<BoxStatus> {
  posted.length = 0;
  reporter.flush();
  // The push awaits one session probe per agent before it posts.
  for (let i = 0; i < 200 && posted.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const snap = posted[posted.length - 1]?.payload as BoxStatus | undefined;
  if (!snap) throw new Error('reporter never posted a snapshot');
  return snap;
}

describe('BAKED_AGENT_SESSIONS drift vs the agent registry', () => {
  it('probes every agent the registry ships, under its declared session name', () => {
    // ctl deliberately does NOT import the registry (it is baked into the box
    // image and the host owns the list), so the baked default can only be kept
    // honest from the outside — here.
    // Baked agents only: ctl ships inside the image, so an agent added after the
    // bake cannot be in a compiled-in list — it arrives over `agents.list`
    // (#340), which `agent-registry-fetch.test.ts` covers. A hidden agent is
    // exactly that case.
    //
    // And REPORTING agents only, which is the same rule the fetched list
    // applies (`agent-registry.ts`): an agent declaring no `activitySource` has
    // no tmux session worth probing — a service agent has no tmux session at
    // all — and probing it would add a permanently-`unknown` entry to every
    // snapshot.
    const baked_specs = AGENT_SYNC_SPECS.filter(
      (s) => !s.hidden && s.caps.activitySource.length > 0,
    );
    for (const spec of baked_specs) {
      const baked = BAKED_AGENT_SESSIONS.find((s) => s.agent === spec.id);
      expect(baked, `missing baked session probe for '${spec.id}'`).toBeDefined();
      expect(baked!.sessionName).toBe(spec.sessionName);
    }
    expect(BAKED_AGENT_SESSIONS).toHaveLength(baked_specs.length);
  });
});

describe('snapshot agent map', () => {
  it("reports the Remote Control link from the agent's own line, kept per tmux session", async () => {
    RUNNING.clear();
    PANES.clear();
    IDS.clear();
    const url = 'https://antigravity.google.com/r/0c1d2e3f-aaaa-bbbb-cccc-1234567890ab-v2';
    const said = (u: string): string => `     Open ${u} on another device to take over.\n`;
    const remoteControlLine = new RegExp(
      `Open (https://antigravity\\.google\\.com/r/[A-Za-z0-9-]+) on another device to take over`,
      'gu',
    );
    const { reporter, posted } = makeReporter([
      { agent: 'antigravity', sessionName: 'antigravity', remoteControlLine },
    ] as never);
    const link = async (): Promise<string | undefined> =>
      (await latest(reporter, posted)).agents?.antigravity?.remoteControlUrl;
    RUNNING.add('antigravity');
    IDS.set('antigravity', '$1');
    // A link the agent showed from a file is not its Remote Control link.
    PANES.set('$1', ' README: https://antigravity.google.com/r/ffff-v2\n');
    expect(await link()).toBeUndefined();

    PANES.set('$1', ` Remote control on for this session.\n${said(url)}`);
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now');
    try {
      // No link yet: the next capture waits for the rescan interval.
      spy.mockReturnValue(now + 5_000);
      expect(await link()).toBeUndefined();
      spy.mockReturnValue(now + 16_000);
      expect(await link()).toBe(url);
      // Read again at the next check with the link scrolled out: still the session's.
      PANES.set('$1', 'a long conversation');
      spy.mockReturnValue(now + 90_000);
      expect(await link()).toBe(url);
      // A newer link line in the same session (agy reconnected) replaces it.
      const next = url.replace('0c1d', '9f9f');
      PANES.set('$1', `${said(url)} later\n${said(next)}`);
      spy.mockReturnValue(now + 160_000);
      expect(await link()).toBe(next);
    } finally {
      spy.mockRestore();
    }

    // A new tmux session reads its own pane; an ended one reports nothing.
    IDS.set('antigravity', '$2');
    expect(await link()).toBeUndefined();
    RUNNING.delete('antigravity');
    expect((await latest(reporter, posted)).agents?.antigravity).toBeUndefined();
  });

  it('backs off reading a pane that shows no Remote Control link', async () => {
    RUNNING.clear();
    PANES.clear();
    IDS.clear();
    const reads: string[] = [];
    const posted: Posted[] = [];
    const sup = Object.assign(new EventEmitter(), {
      list: () => [],
      listTasks: () => [],
      serviceProbePorts: () => new Map<string, number>(),
      probedServices: () => new Set<string>(),
      serviceExposes: () => new Map<string, { port: number; as: number }>(),
      webProxyState: () => ({ port: 80, target: null }),
    });
    type Opts = ConstructorParameters<typeof StatusReporter>[0];
    const reporter = new StatusReporter({
      supervisor: sup as unknown as Opts['supervisor'],
      relay: {
        enabled: true,
        post: (type: string, payload: unknown) => {
          posted.push({ type, payload });
          return Promise.resolve({ ok: true, status: 202 });
        },
      } as unknown as Opts['relay'],
      boxId: 'b1',
      sessions: [
        { agent: 'antigravity', sessionName: 'antigravity', remoteControlLine: /Open (\S+) on/gu },
      ],
      capturePane: (t) => {
        reads.push(t);
        return Promise.resolve('no link here');
      },
      debounceMs: 0,
      periodicMs: 60_000,
    });
    RUNNING.add('antigravity');
    IDS.set('antigravity', '$1');
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now');
    try {
      // Snapshots every 15 s for 10 minutes: reads back off 15 s, 30 s, 60 s ... 5 min.
      for (let t = 0; t <= 600_000; t += 15_000) {
        spy.mockReturnValue(now + t);
        await latest(reporter, posted);
      }
    } finally {
      spy.mockRestore();
    }
    expect(reads.length).toBeLessThanOrEqual(8);
    expect(reads.length).toBeGreaterThanOrEqual(4);
  });

  it('writes the legacy named blocks as a DERIVED mirror of the map', async () => {
    // The mirror is what keeps a host or hub older than this build reading
    // activity at all. If it ever stops tracking the map, that back-compat is
    // silently gone, so assert the two agree rather than that the fields exist.
    RUNNING.clear();
    const { reporter, posted } = makeReporter();
    reporter.setAgentState('claude', 'working');
    reporter.setAgentState('codex', 'idle');
    const snap = await latest(reporter, posted);

    expect(snap.agents?.claude?.state).toBe('working');
    expect(snap.claude?.state).toBe('working');
    expect(snap.codex?.state).toBe('idle');
    for (const key of LEGACY_AGENT_STATUS_KEYS) {
      expect(snap[key as 'claude']).toEqual(snap.agents?.[key]);
    }
    // And the map is recoverable from either half.
    expect(normalizeAgentStatus(snap)).toEqual(snap.agents);
  });

  it('omits an agent with nothing to report', async () => {
    RUNNING.clear();
    const { reporter, posted } = makeReporter();
    reporter.setAgentState('claude', 'idle');
    const snap = await latest(reporter, posted);
    expect(Object.keys(snap.agents ?? {})).toEqual(['claude']);
    expect(snap.codex).toBeUndefined();
  });

  it('reports an agent whose tmux session is up even before it reports a state', async () => {
    RUNNING.clear();
    RUNNING.add('codex');
    TITLES.set('codex', 'fixing the parser');
    const { reporter, posted } = makeReporter();
    const snap = await latest(reporter, posted);
    expect(snap.agents?.codex).toEqual({
      state: 'unknown',
      updatedAt: null,
      sessionRunning: true,
      sessionTitle: 'fixing the parser',
    });
    TITLES.clear();
  });

  it('carries an agent this binary was never baked with', async () => {
    // The payoff: a host-supplied session list makes a post-bake agent report
    // activity with no change to ctl and no re-bake.
    RUNNING.clear();
    RUNNING.add('openclaw');
    const { reporter, posted } = makeReporter([{ agent: 'openclaw', sessionName: 'openclaw' }]);
    reporter.setAgentState('openclaw', 'working');
    const snap = await latest(reporter, posted);
    expect(snap.agents?.openclaw?.state).toBe('working');
    // ...and it is deliberately absent from the legacy mirror: no old reader has
    // a field for it, so inventing one would not help.
    expect(Object.keys(snap).filter((k) => k === 'openclaw')).toEqual([]);
  });

  it('upgrades the probed list at runtime without losing recorded state', async () => {
    RUNNING.clear();
    const { reporter, posted } = makeReporter();
    reporter.setAgentState('codex', 'working');
    reporter.setSessions([{ agent: 'codex', sessionName: 'codex-custom' }]);
    const snap = await latest(reporter, posted);
    expect(snap.agents?.codex?.state).toBe('working');
    expect(reporter.watchedSessions()).toEqual([{ agent: 'codex', sessionName: 'codex-custom' }]);
  });

  it('refuses an empty session list rather than going blind', async () => {
    const { reporter } = makeReporter();
    reporter.setSessions([]);
    expect(reporter.watchedSessions()).toEqual(BAKED_AGENT_SESSIONS);
  });

  it('drops a working agent whose tmux session died, so it stops reading `working`', async () => {
    // An OOM took the box's tmux server down mid-turn: no Stop hook fired, so the
    // last report was `working`, and the hub kept showing it for an hour.
    for (const agent of ['claude', 'codex', 'opencode', 'pi']) {
      RUNNING.clear();
      RUNNING.add(agent);
      const { reporter, posted } = makeReporter();
      reporter.setAgentState(agent, 'working', { sessionId: 's1' });
      expect((await latest(reporter, posted)).agents?.[agent]?.state).toBe('working');

      RUNNING.clear();
      const snap = await latest(reporter, posted);
      expect(snap.agents?.[agent]).toBeUndefined();
      expect(reporter.agentStates()[agent]?.state).toBe('unknown');
    }
    // An agent that reports again after the restart is live again.
    RUNNING.clear();
    RUNNING.add('claude');
    const { reporter, posted } = makeReporter();
    reporter.setAgentState('claude', 'working');
    await latest(reporter, posted);
    RUNNING.clear();
    await latest(reporter, posted);
    RUNNING.add('claude');
    reporter.setAgentState('claude', 'idle');
    expect((await latest(reporter, posted)).agents?.claude?.state).toBe('idle');
  });

  it('keeps the state and a pending question through a probe that failed', async () => {
    // A `tmux has-session` that times out under memory pressure says nothing
    // about the agent; it must not erase a question the user still has to answer.
    RUNNING.clear();
    RUNNING.add('claude');
    TITLES.set('claude', 'Fix the login page');
    const { reporter, posted } = makeReporter();
    const question = { questions: [{ question: 'go?', options: [] }], capturedAt: 'x' };
    reporter.setAgentState('claude', 'question', { question });
    await latest(reporter, posted);
    PROBE_FAILS.add('claude');
    const during = await latest(reporter, posted);
    expect(during.agents?.claude?.state).toBe('question');
    expect(during.agents?.claude?.sessionRunning).toBe(true);
    expect(during.agents?.claude?.sessionTitle).toBe('Fix the login page');
    PROBE_FAILS.clear();
    TITLES.clear();
    const after = await latest(reporter, posted);
    expect(after.agents?.claude?.state).toBe('question');
    expect(after.agents?.claude?.question).toEqual(question);
  });

  it('keeps a pending question off a dead agent', async () => {
    RUNNING.clear();
    RUNNING.add('claude');
    const { reporter, posted } = makeReporter();
    const question = { questions: [{ question: 'go?', options: [] }], capturedAt: 'x' };
    reporter.setAgentState('claude', 'question', { question });
    await latest(reporter, posted);
    RUNNING.clear();
    await latest(reporter, posted);
    RUNNING.add('claude');
    const snap = await latest(reporter, posted);
    expect(snap.agents?.claude?.state).toBe('unknown');
    expect(snap.agents?.claude?.question).toBeUndefined();
  });

  it('does not let a slow probe of the dead session wipe the agent that came back', async () => {
    RUNNING.clear();
    RUNNING.add('claude');
    const { reporter, posted } = makeReporter();
    reporter.setAgentState('claude', 'working');
    await latest(reporter, posted);
    // A probe asks tmux while the session is down and answers late...
    RUNNING.delete('claude');
    let release: () => void = () => {};
    HOLD.next = new Promise<void>((r) => (release = r));
    posted.length = 0;
    reporter.flush();
    await new Promise((r) => setTimeout(r, 5));
    // ...while the agent is restarted and reports again, and a second push is asked for.
    RUNNING.add('claude');
    await new Promise((r) => setTimeout(r, 2));
    reporter.setAgentState('claude', 'working');
    reporter.flush();
    release();
    await new Promise((r) => setTimeout(r, 30)); // the held push, then the coalesced one
    const after = await latest(reporter, posted);
    expect(after.agents?.claude?.state).toBe('working');
    expect(after.agents?.claude?.sessionRunning).toBe(true);
  });

  it('drops a late hook that lands after the session ended', async () => {
    RUNNING.clear();
    RUNNING.add('claude');
    const { reporter, posted } = makeReporter();
    reporter.setAgentState('claude', 'working');
    await latest(reporter, posted);
    RUNNING.delete('claude');
    expect((await latest(reporter, posted)).agents?.claude).toBeUndefined();
    // the dying agent's Stop hook arrives after the edge
    reporter.setAgentState('claude', 'idle');
    await new Promise((r) => setTimeout(r, 2));
    expect((await latest(reporter, posted)).agents?.claude).toBeUndefined();
    // a new session reports normally again
    RUNNING.add('claude');
    reporter.setAgentState('claude', 'working');
    expect((await latest(reporter, posted)).agents?.claude?.state).toBe('working');
  });

  it('keeps an agent whose tmux session was renamed', async () => {
    RUNNING.clear();
    IDS.clear();
    RUNNING.add('claude');
    IDS.set('claude', '$3');
    const { reporter, posted } = makeReporter();
    reporter.setAgentState('claude', 'working');
    await latest(reporter, posted);
    // `tmux rename-session -t claude work`
    RUNNING.delete('claude');
    IDS.delete('claude');
    RUNNING.add('work');
    IDS.set('work', '$3');
    const after = await latest(reporter, posted);
    expect(after.agents?.claude?.state).toBe('working');
    expect(after.agents?.claude?.sessionRunning).toBe(true);
    RUNNING.delete('work');
    IDS.clear();
  });

  it('keeps the sticky end-plan payload per agent, independently', async () => {
    RUNNING.clear();
    const { reporter, posted } = makeReporter();
    const plan = { plan: 'do X', capturedAt: '2026-08-30T00:00:00.000Z' };
    reporter.setAgentState('claude', 'end-plan', { plan });
    reporter.setAgentState('codex', 'working');
    // codex going to `working` must not clear claude's sticky state.
    const snap = await latest(reporter, posted);
    expect(snap.agents?.claude?.state).toBe('end-plan');
    expect(snap.agents?.claude?.plan).toEqual(plan);
    expect(snap.agents?.codex?.state).toBe('working');
  });
});
