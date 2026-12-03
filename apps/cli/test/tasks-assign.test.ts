import { describe, expect, it } from 'vitest';
import { thisMachine } from '@agentbox/config';
import { parseTaskIds, preflightTaskAssignment, TaskIdError } from '../src/lib/tasks-assign.js';
import type { HubApiClient } from '../src/control-plane/hub-api-client.js';

describe('parseTaskIds', () => {
  it('splits, trims and dedupes', () => {
    expect(parseTaskIds('T-1, T-2 ,T-1')).toEqual(['T-1', 'T-2']);
  });

  it('rejects an id that is not T-<number>', () => {
    expect(() => parseTaskIds('T-1,nope')).toThrow(TaskIdError);
    expect(() => parseTaskIds('t-1')).toThrow(TaskIdError);
    expect(() => parseTaskIds('T-')).toThrow(TaskIdError);
  });

  it('rejects an empty list', () => {
    expect(() => parseTaskIds('')).toThrow(TaskIdError);
    expect(() => parseTaskIds(' , ')).toThrow(TaskIdError);
  });
});

describe('preflightTaskAssignment and whose list a task is on', () => {
  const root = '/tmp/agentbox-preflight-project';
  const tasks = [
    { id: 'T-1', assigneeUserId: 'u-me' },
    { id: 'T-2', assigneeUserId: 'u-walter', assignee: { id: 'u-walter', name: 'Walter' } },
    { id: 'T-3' },
  ];
  const client = {
    listWorkspaces: async () => [
      {
        id: 'ws1',
        name: 'w',
        hosts: { [thisMachine().id ?? 'm']: { root, label: 'pc' } },
        root,
        projects: [],
      },
    ],
    listTasks: async (_ws: string, f: { assigneeUserId?: string } = {}) =>
      f.assigneeUserId === 'me' ? tasks.filter((t) => t.assigneeUserId === 'u-me') : tasks,
  } as unknown as HubApiClient;

  it('takes my tasks and unassigned ones', async () => {
    await expect(preflightTaskAssignment(client, root, ['T-1', 'T-3'])).resolves.toBe('ws1');
  });

  it("refuses a teammate's task before anything is created, naming them", async () => {
    await expect(preflightTaskAssignment(client, root, ['T-1', 'T-2'])).rejects.toThrow(
      /T-2 is on Walter's list/,
    );
  });

  it('checks against --owner when one is given', async () => {
    await expect(preflightTaskAssignment(client, root, ['T-2'], 'u-walter')).resolves.toBe('ws1');
    await expect(preflightTaskAssignment(client, root, ['T-1'], 'u-walter')).rejects.toBeInstanceOf(
      TaskIdError,
    );
  });
});
