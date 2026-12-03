// The reassign slice (assign.ts) wired to this hub: the relay store holds the
// registration, `state.json` the record, the provider reaches the box's tmux.
import { ALL_ORGANIZATIONS } from '@agentbox/core';
import { recordActivity } from '@agentbox/relay';
import { mutateState, readState } from '@agentbox/sandbox-core';
import { isMember } from '../../(iam)/lib/people';
import { createAssignBackend } from './assign';
import { providerForBox, type BoxBackendDeps } from './box-access';

/** Detach every client of the box user's tmux server; prints how many. */
const DETACH_SCRIPT = [
  'n=0',
  'for c in $(tmux list-clients -F "#{client_name}" 2>/dev/null); do',
  '  tmux detach-client -t "$c" 2>/dev/null && n=$((n+1))',
  'done',
  'echo "$n"',
].join('\n');

export function createBoxAssignBackend({ handle }: Pick<BoxBackendDeps, 'handle'>) {
  return createAssignBackend({
    getRegistration: (id) => handle.store.getBox(id, ALL_ORGANIZATIONS),
    putRegistration: (reg) => handle.store.registerBox(reg),
    getRecord: async (id) => (await readState()).boxes.find((b) => b.id === id),
    setRecordOwner: (id, userId) =>
      mutateState((state) => ({
        ...state,
        boxes: state.boxes.map((b) => (b.id === id ? { ...b, ownerUserId: userId } : b)),
      })),
    async recordAssigned(ctx) {
      await recordActivity({
        type: 'box.assigned',
        id: `${ctx.jobId}:assigned`,
        actor: 'human',
        boxId: ctx.boxId,
        toUserId: ctx.to,
        ...(ctx.from ? { fromUserId: ctx.from } : {}),
        ...(ctx.by ? { actorUserId: ctx.by } : {}),
        tenant: ctx.tenant,
      });
    },
    notify: () => handle.hubNotifier.notify(),
    async detachClients(record) {
      const provider = await providerForBox(record);
      const r = await provider.exec(record, ['bash', '-lc', DETACH_SCRIPT], { user: 'vscode' });
      if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `exit ${String(r.exitCode)}`);
      return Number.parseInt(r.stdout.trim(), 10) || 0;
    },
    isMember,
  });
}
