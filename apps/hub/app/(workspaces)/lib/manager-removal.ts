// The workspace steps of a removal (`(iam)/lib/removal.ts`): the person's
// managers are stopped and left unassigned (their records stay), and their
// open tasks are listed for the remover; nothing dispatches them now, so
// someone has to take them.
import type { PlannedItem, RemovalStepDef } from '../../(iam)/lib/removal';

export interface ManagerRemovalDeps {
  managers(): Promise<
    { id: string; workspaceId: string; agent: string; host: string; ownerUserId?: string }[]
  >;
  stop(id: string): Promise<{ ok: true; notice?: string } | { ok: false; error: string }>;
  clearOwner(workspaceId: string, id: string): Promise<void>;
  /** Open tasks assigned to `userId`, every workspace. */
  openTasks(userId: string): Promise<{ id: string; title: string; workspace: string }[]>;
}

export function managersRemovalStep(deps: ManagerRemovalDeps): RemovalStepDef {
  return {
    name: 'managers',
    title: 'Managers',
    order: 55,
    async plan(t) {
      return (await deps.managers())
        .filter((m) => m.ownerUserId === t.userId)
        .map((m) => ({
          id: `manager:${m.workspaceId}/${m.id}`,
          label: `${m.agent} manager on ${m.host}`,
        }));
    },
    async run(_t, item) {
      const [workspaceId, id] = item.id.slice('manager:'.length).split('/') as [string, string];
      await deps.clearOwner(workspaceId, id);
      const r = await deps.stop(id);
      if (!r.ok) return { retry: `unassigned, not stopped: ${r.error}` };
      return r.notice ? `stopped and unassigned (${r.notice})` : 'stopped and unassigned';
    },
  };
}

export function tasksRemovalStep(deps: Pick<ManagerRemovalDeps, 'openTasks'>): RemovalStepDef {
  return {
    name: 'tasks',
    title: 'Open tasks',
    order: 60,
    notice: true,
    notes: ['Their open tasks stay assigned to them; nothing runs them until someone takes them.'],
    async plan(t): Promise<PlannedItem[]> {
      return (await deps.openTasks(t.userId)).map((task) => ({
        id: `task:${task.id}`,
        label: `${task.title} (${task.workspace})`,
      }));
    },
  };
}

/** The hub's own deps. */
export async function hubManagerRemovalDeps(): Promise<ManagerRemovalDeps> {
  const relay = await import('@agentbox/relay');
  const backend = () => {
    const b = globalThis.__AGENTBOX_HUB_BACKEND;
    if (!b) throw new Error('the hub backend is not up');
    return b;
  };
  return {
    managers: () => relay.managerStore().listManagers(),
    async stop(id) {
      const r = await backend().stopManager(id);
      return r.ok
        ? { ok: true, ...(r.notice ? { notice: r.notice } : {}) }
        : { ok: false, error: 'error' in r ? String(r.error) : 'the stop failed' };
    },
    async clearOwner(workspaceId, id) {
      await relay.managerStore().patchManager(workspaceId, id, { ownerUserId: null });
    },
    async openTasks(userId) {
      const out: { id: string; title: string; workspace: string }[] = [];
      for (const ws of await relay.listWorkspaces()) {
        for (const task of await relay.readTasks(ws.id)) {
          if (task.assigneeUserId === userId && task.status !== 'done') {
            out.push({ id: `${ws.id}/${task.id}`, title: task.title, workspace: ws.name });
          }
        }
      }
      return out;
    },
  };
}
