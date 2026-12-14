import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// login-fanout reads ~/.agentbox/state.json: never the real one.
process.env.HOME = mkdtempSync(join(tmpdir(), 'renew-both-hubs-'));

/**
 * A login renewed beside a control box reaches this machine's boxes too
 * (docs/plans/local-hub-exception-plan.md, decision 7): the control box renews
 * its boxes, this machine's hub its own (a vz VM, a docker box), each under the
 * account's id on that hub.
 */
const LOCAL = 'http://local.test';
const PLANE = 'http://plane.test';

vi.mock('../src/commands/control-plane.js', () => ({
  resolveHubApiTarget: async (_url: string | undefined, opts: { preferLocal?: boolean } = {}) => ({
    url: opts.preferLocal ? LOCAL : PLANE,
    apiKey: 'k',
  }),
}));
vi.mock('@clack/prompts', () => ({
  log: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), message: vi.fn() },
  spinner: () => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() }),
}));

const { fanOutLoginTo, renewTargets } = await import('../src/lib/login-fanout.js');

let calls: { url: string; body: unknown }[] = [];

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : undefined;
    const url = req ? req.url : String(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/health')) return json({ ok: true, apiVersion: 'v1' });
    const text = req ? await req.text() : typeof init?.body === 'string' ? init.body : '';
    calls.push({ url: url.replace('/api/v1', ''), body: text ? JSON.parse(text) : undefined });
    return json({ pushed: 1, failed: 0, output: [] });
  });
});

const base = { preferLocal: false, hubId: 'work', localId: 'work-mac', localBoxes: 0 };

describe('renewTargets', () => {
  it('no control box elsewhere: the one hub, as before', () => {
    expect(renewTargets({ ...base, remote: false, localBoxes: 3 })).toEqual([
      { preferLocal: false, id: 'work' },
    ]);
    expect(renewTargets({ ...base, remote: false, preferLocal: true })).toEqual([
      { preferLocal: true, id: 'work' },
    ]);
  });

  it('a control box and no local boxes on the account: the control box only', () => {
    expect(renewTargets({ ...base, remote: true })).toEqual([{ preferLocal: false, id: 'work' }]);
  });

  it('a control box and local boxes: both hubs, each under its own id', () => {
    expect(renewTargets({ ...base, remote: true, localBoxes: 1 })).toEqual([
      { preferLocal: false, id: 'work' },
      { preferLocal: true, id: 'work-mac' },
    ]);
  });

  it('--box: each box on the hub that owns it', () => {
    const boxes = [
      { id: 'cloud1', local: false },
      { id: 'vz1', local: true },
      { id: 'cloud2', local: false },
    ];
    expect(renewTargets({ ...base, remote: true, boxes })).toEqual([
      { preferLocal: false, id: 'work', boxIds: ['cloud1', 'cloud2'] },
      { preferLocal: true, id: 'work-mac', boxIds: ['vz1'] },
    ]);
    expect(renewTargets({ ...base, remote: true, boxes: [{ id: 'vz1', local: true }] })).toEqual([
      { preferLocal: true, id: 'work-mac', boxIds: ['vz1'] },
    ]);
  });
});

describe('fanOutLoginTo', () => {
  it('renews on the control box and on the local hub when local boxes exist', async () => {
    await fanOutLoginTo('claude', renewTargets({ ...base, remote: true, localBoxes: 1 }));
    expect(calls.map((c) => c.url)).toEqual([
      `${PLANE}/accounts/claude/work/renew`,
      `${LOCAL}/accounts/claude/work-mac/renew`,
    ]);
  });

  it('sends --box ids to the hub that owns each', async () => {
    await fanOutLoginTo(
      'claude',
      renewTargets({
        ...base,
        remote: true,
        boxes: [
          { id: 'cloud1', local: false },
          { id: 'vz1', local: true },
        ],
      }),
    );
    expect(calls).toEqual([
      { url: `${PLANE}/accounts/claude/work/renew`, body: { boxIds: ['cloud1'] } },
      { url: `${LOCAL}/accounts/claude/work-mac/renew`, body: { boxIds: ['vz1'] } },
    ]);
  });
});
