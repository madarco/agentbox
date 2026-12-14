// Writing a box owner's own instructions into a running box on demand
// (`POST /boxes/{id}/instructions/apply`). Always the OWNER's text, whoever
// asks: the caller only chooses when, never whose.
import { ALL_ORGANIZATIONS } from '@agentbox/core';
import {
  writeOwnerInstructionsIntoBox,
  type BoxInstructionsDeps,
} from '../../(user)/lib/box-instructions';
import { errMsg, resolveBoxProvider, type BoxBackendDeps } from './box-access';
import type { BoxInstructionsApplyResult } from './backend-types';

export function createBoxInstructionsBackend(
  { handle, hydrate }: BoxBackendDeps,
  instructions: BoxInstructionsDeps = {},
) {
  return {
    async applyBoxInstructions(id: string): Promise<BoxInstructionsApplyResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, code: 'not_found', error: `box ${id} not found` };
        const reg = await handle.store.getBox(id, ALL_ORGANIZATIONS).catch(() => undefined);
        // The registration is what a reassign moves first; the record follows.
        const owner = reg?.ownerUserId ?? rp.box.ownerUserId ?? null;
        const r = await writeOwnerInstructionsIntoBox(
          owner,
          async (argv) => {
            // Not woken: a paused cloud box answers `not-running`, and the caller
            // applies again once it runs.
            const state = await rp.provider.probeState(rp.box).catch(() => 'running');
            if (state !== 'running') return null;
            return rp.provider.exec(rp.box, argv, { user: 'vscode' });
          },
          instructions,
        );
        if (r.status === 'not-running') return { ok: true, boxId: id, status: 'not-running' };
        return {
          ok: true,
          boxId: id,
          status: 'applied',
          detail: r.text
            ? `the owner's instructions (${r.detail})`
            : 'the owner has none: removed any',
        };
      } catch (err) {
        return { ok: false, code: 'conflict', error: errMsg(err) };
      }
    },
  };
}
