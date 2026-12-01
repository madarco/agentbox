// The workspaces contract's input schemas: what a body may carry, the message a
// bad one answers, and the values a handler receives.
import { afterEach, describe, expect, it } from 'vitest';
import type { AnySchema } from '@orpc/contract';
import {
  managersContract,
  MANAGER_AGENT_NAMES,
  setManagerAgents,
  timelineEventInputSchema,
  workspacesContract,
} from '../src/index.js';

type Proc = { '~orpc': { inputSchema?: AnySchema } };

/** Validates `{ body }` against a procedure's input; `ok` with the parsed body, or the first message. */
function parseBody(proc: Proc, body: unknown) {
  const res = proc['~orpc'].inputSchema!['~standard'].validate({
    params: { id: 'w', taskId: 'T-1' },
    body,
  });
  if (res instanceof Promise) throw new Error('async schema');
  if (res.issues) return { ok: false as const, message: res.issues[0]!.message };
  return { ok: true as const, value: (res.value as { body: Record<string, unknown> }).body };
}

function parseQuery(proc: Proc, query: Record<string, string>) {
  const res = proc['~orpc'].inputSchema!['~standard'].validate({ params: { id: 'w' }, query });
  if (res instanceof Promise) throw new Error('async schema');
  if (res.issues) return { ok: false as const, message: res.issues[0]!.message };
  return { ok: true as const, value: (res.value as { query: Record<string, unknown> }).query };
}

afterEach(() => setManagerAgents(() => MANAGER_AGENT_NAMES));

describe('workspaces.add', () => {
  const add = (b: unknown) => parseBody(workspacesContract.add, b);
  it('takes the scan the caller ran: host, absolute root, and its projects', () => {
    expect(
      add({
        host: 'laptop',
        root: '/Users/me/code',
        projects: [{ path: '/Users/me/code/app', repoUrl: 'git@github.com:acme/app.git' }],
      }),
    ).toMatchObject({
      ok: true,
      value: {
        host: 'laptop',
        root: '/Users/me/code',
        projects: [{ path: '/Users/me/code/app', repoUrl: 'git@github.com:acme/app.git' }],
      },
    });
    // The folder is the CALLER's, so a path this hub does not have is fine.
    expect(add({ host: 'laptop', root: '/not/here' })).toMatchObject({
      ok: true,
      value: { projects: [] },
    });
  });

  it('refuses a missing host, a relative path and a bad name or id', () => {
    const base = { host: 'laptop', root: '/a', projects: [] };
    expect(add({ root: '/a' })).toEqual({
      ok: false,
      message: 'host is required (the hostname the folders are on)',
    });
    expect(add({ ...base, root: 'code' })).toEqual({ ok: false, message: 'root must be absolute' });
    expect(add([1])).toEqual({ ok: false, message: 'body must be a JSON object' });
    expect(add({ ...base, projects: [{ path: 'rel' }] })).toMatchObject({ ok: false });
    expect(add({ ...base, name: 'x'.repeat(61) })).toMatchObject({ ok: false });
    expect(add({ ...base, name: '   ' })).toEqual({ ok: false, message: 'name must not be empty' });
    expect(add({ ...base, id: 'not-an-id' })).toMatchObject({ ok: false });
    expect(add({ ...base, id: '0123456789abcdef' })).toMatchObject({ ok: true });
  });
});

describe('workspaces.addTask', () => {
  const create = (b: unknown) => parseBody(workspacesContract.addTask, b);
  it('requires a non-empty title and trims it', () => {
    expect(create({ title: '  ship it  ' })).toMatchObject({
      ok: true,
      value: { title: 'ship it' },
    });
    expect(create({ title: '   ' })).toEqual({
      ok: false,
      message: 'title is required (non-empty string)',
    });
    expect(create({})).toMatchObject({ ok: false });
  });

  it('validates dependsOn ids, createdBy and the external ref', () => {
    expect(create({ title: 'a', dependsOn: ['T-1', 'T-2'] })).toMatchObject({ ok: true });
    expect(create({ title: 'a', dependsOn: ['nope'] })).toEqual({
      ok: false,
      message: 'dependsOn entries must be task ids like T-1',
    });
    expect(create({ title: 'a', createdBy: 'robot' })).toMatchObject({ ok: false });
    expect(create({ title: 'a', externalRef: { kind: 'linear' } })).toEqual({
      ok: false,
      message: 'externalRef.id is required (string)',
    });
    expect(create({ title: 'a', externalRef: { kind: 'linear', id: 'ENG-1' } })).toMatchObject({
      ok: true,
    });
  });

  it('refuses a task assigned to a box AND a job, and trims a note away when blank', () => {
    expect(create({ title: 'a', boxId: 'b', boxJobId: 'j' })).toEqual({
      ok: false,
      message: 'send either boxId or boxJobId, not both',
    });
    expect(create({ title: 'a', note: '   ' })).toMatchObject({
      ok: true,
      value: { note: undefined },
    });
    expect(create({ title: 't', managerId: '0123456789abcdef' })).toMatchObject({
      ok: true,
      value: { managerId: '0123456789abcdef' },
    });
  });
});

describe('workspaces.updateTask', () => {
  const update = (b: unknown) => parseBody(workspacesContract.updateTask, b);
  it('distinguishes a cleared project from an untouched one', () => {
    expect(update({ projectId: null })).toMatchObject({ ok: true, value: { projectId: null } });
    const untouched = update({ title: 'x' });
    expect(untouched.ok && untouched.value.projectId).toBeUndefined();
  });

  it('validates the status and refuses an empty patch', () => {
    expect(update({ status: 'done' })).toMatchObject({ ok: true });
    expect(update({ status: 'nope' })).toMatchObject({ ok: false });
    expect(update({})).toEqual({ ok: false, message: 'no updatable field in body' });
    expect(update({ note: 'why' })).toEqual({ ok: false, message: 'no updatable field in body' });
  });

  it('accepts an empty dependsOn as "clear the dependencies", and null clears the manager', () => {
    expect(update({ dependsOn: [] })).toMatchObject({ ok: true, value: { dependsOn: [] } });
    expect(update({ dependsOn: ['x'] })).toMatchObject({ ok: false });
    expect(update({ managerId: null })).toMatchObject({ ok: true, value: { managerId: null } });
    expect(update({ managerId: 'x' })).toEqual({
      ok: false,
      message: 'managerId must be a manager id (16 hex)',
    });
  });
});

describe('task assignment', () => {
  const one = (b: unknown) => parseBody(workspacesContract.assignTask, b);
  const bulk = (b: unknown) => parseBody(workspacesContract.assignTasks, b);
  it('needs exactly one target', () => {
    expect(one({ boxId: 'b' })).toMatchObject({ ok: true });
    expect(one({ boxJobId: 'j' })).toMatchObject({ ok: true });
    expect(one({})).toEqual({ ok: false, message: 'boxId or boxJobId is required' });
    expect(one({ boxId: 'b', boxJobId: 'j' })).toMatchObject({ ok: false });
  });

  it('requires task ids on the bulk form only', () => {
    expect(bulk({ boxId: 'b' })).toEqual({
      ok: false,
      message: 'ids is required (non-empty array of task ids)',
    });
    expect(bulk({ ids: ['T-1'], boxId: 'b' })).toMatchObject({ ok: true });
    expect(bulk({ ids: ['oops'], boxId: 'b' })).toMatchObject({ ok: false });
  });

  it('reorder requires a non-empty list of task ids', () => {
    const reorder = (b: unknown) => parseBody(workspacesContract.reorderTasks, b);
    expect(reorder({ ids: ['T-2', 'T-1'] })).toMatchObject({ ok: true });
    expect(reorder({ ids: [] })).toMatchObject({ ok: false });
    expect(reorder({})).toMatchObject({ ok: false });
  });
});

describe('workspaces.startManager', () => {
  const start = (b: unknown) => parseBody(workspacesContract.startManager, b);
  it('requires a known agent, from the registry the hub installed', () => {
    expect(start({ agent: 'claude' })).toMatchObject({ ok: true });
    expect(start({})).toEqual({
      ok: false,
      message: 'agent must be one of claude, codex, opencode, pi',
    });
    expect(start({ agent: 'gemini' })).toMatchObject({ ok: false });
    setManagerAgents(() => ['claude', 'gemini']);
    expect(start({ agent: 'gemini' })).toMatchObject({ ok: true });
    expect(start({ agent: 'pi' })).toEqual({
      ok: false,
      message: 'agent must be one of claude, gemini',
    });
  });

  it('refuses a free-form command: the manager runs on the hub host, not in a box', () => {
    const withArgv = start({ agent: 'claude', argv: ['curl'] });
    expect(withArgv.ok && 'argv' in withArgv.value).toBe(false);
  });

  it('refuses a sessionId that would read as a flag to the agent', () => {
    // The id lands in the agent's argv on the hub's OWN host, where both agents
    // expose a flag that drops their approval gate.
    for (const sessionId of [
      '--dangerously-skip-permissions',
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      '--config=x',
      'has space',
      '../../etc/passwd',
    ]) {
      expect(start({ agent: 'claude', sessionId })).toEqual({
        ok: false,
        message: 'sessionId must be alphanumeric with - or _',
      });
    }
    expect(
      start({ agent: 'codex', sessionId: '01a07b01-5831-7302-b856-b0adfbfccad9' }),
    ).toMatchObject({ ok: true });
    expect(start({ agent: 'claude', restart: 'yes' })).toMatchObject({ ok: false });
  });
});

describe('managers.detect', () => {
  const detect = (b: unknown) => parseBody(managersContract.detect, b);
  const base = { agent: 'claude', sessionId: '5edc0ee0-ce9a-4e30-962d-bc630388d8bc', cwd: '/w' };

  it('accepts a session with its optional process facts', () => {
    expect(
      detect({ ...base, pid: 12, host: 'laptop', managerId: '0123456789abcdef' }),
    ).toMatchObject({
      ok: true,
      value: { pid: 12, host: 'laptop', managerId: '0123456789abcdef' },
    });
  });

  it('refuses what could not be a session', () => {
    setManagerAgents(() => ['claude']);
    expect(detect({ ...base, agent: 'openclaw' })).toMatchObject({ ok: false });
    expect(detect({ ...base, sessionId: '--dangerously-skip-permissions' })).toMatchObject({
      ok: false,
    });
    expect(detect({ ...base, cwd: 'relative' })).toMatchObject({ ok: false });
    expect(detect({ ...base, pid: -1 })).toMatchObject({ ok: false });
    expect(detect({ ...base, pid: 1.5 })).toMatchObject({ ok: false });
    expect(detect({ ...base, managerId: 'nope' })).toMatchObject({ ok: false });
    expect(detect({ ...base, boxId: 'b', boxJobId: 'j' })).toMatchObject({ ok: false });
    expect(detect({ ...base, machineId: '11111111-2222-4333-8444-555555555555' })).toEqual({
      ok: false,
      message: 'machineId needs host (its hostname label)',
    });
  });
});

describe('managers.message', () => {
  const msg = (b: unknown) => parseBody(managersContract.message, b);
  it('accepts a repo alongside prNumber and refuses a bad or orphan one', () => {
    expect(msg({ text: 'go', prNumber: 3, repo: 'o/r' })).toEqual({
      ok: true,
      value: { text: 'go', prNumber: 3, repo: 'o/r' },
    });
    expect(msg({ text: 'go', prNumber: 3, repo: 'o/r/x' }).ok).toBe(false);
    expect(msg({ text: 'go', prNumber: 3, repo: 7 }).ok).toBe(false);
    expect(msg({ text: 'go', repo: 'o/r' })).toEqual({ ok: false, message: 'repo needs prNumber' });
    expect(msg({ text: '  ' })).toEqual({
      ok: false,
      message: 'text is required (non-empty string)',
    });
  });
});

describe('workspaces.timeline query', () => {
  const q = (query: Record<string, string>) => parseQuery(workspacesContract.timeline, query);
  it('turns sync=0 into sync: false and leaves any other value to the default', () => {
    expect(q({ limit: '2', sync: '0' })).toMatchObject({
      ok: true,
      value: { limit: 2, sync: false },
    });
    expect(q({ sync: '1' })).toMatchObject({ ok: true, value: { sync: undefined } });
    expect(q({ limit: '501' })).toEqual({
      ok: false,
      message: 'limit must be an integer from 1 to 500',
    });
    expect(q({ before: 'nope' })).toEqual({
      ok: false,
      message: 'before must be an ISO date-time',
    });
    expect(q({ since: '2026-09-01T10:00:00Z' })).toMatchObject({
      ok: true,
      value: { since: '2026-09-01T10:00:00.000Z' },
    });
  });
});

describe('a forwarded timeline event', () => {
  const parse = (b: unknown) => timelineEventInputSchema.safeParse(b);
  const base = { type: 'box.ready', actor: 'box' };

  it('accepts the actors a forwarder may claim, never github', () => {
    for (const actor of ['box', 'hub', 'manager', 'human']) {
      expect(parse({ ...base, actor }).success).toBe(true);
    }
    for (const actor of ['github', 'nobody']) {
      expect(parse({ ...base, actor }).error?.issues[0]?.message).toContain('actor must be one of');
    }
  });

  it('drops a client id, normalizes the time and caps the text', () => {
    const parsed = parse({
      ...base,
      id: 'forged',
      at: '2026-09-01T10:00:00Z',
      key: 'k'.repeat(300),
    });
    expect(parsed.data).not.toHaveProperty('id');
    expect(parsed.data?.at).toBe('2026-09-01T10:00:00.000Z');
    expect(parsed.data?.key).toHaveLength(200);
  });

  it('checks the shapes it carries', () => {
    expect(parse({ ...base, taskIds: [1] }).success).toBe(false);
    expect(parse({ ...base, task: { id: 'nope', title: 'x' } }).success).toBe(false);
    expect(parse({ ...base, pr: { repo: 'o/r' } }).success).toBe(false);
    expect(parse({ ...base, pr: { repo: 'o/r', number: 4 } }).data?.pr).toMatchObject({
      title: '',
      url: '',
    });
  });
});
