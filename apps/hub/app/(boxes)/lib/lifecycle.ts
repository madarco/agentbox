// Start, pause, resume, stop, destroy, rename, and the desktop's prep step.
import { loadEffectiveConfig } from '@agentbox/config';
import type { BoxRecord, Provider } from '@agentbox/core';
import { deleteJob, dropLoginClear, readJob } from '@agentbox/relay';
import { openWebAppOnVncScreen } from '@agentbox/sandbox-cloud';
import {
  autoWriteSshConfig,
  isControlBoxProcess,
  readState,
  removeBoxRecord,
  setBoxDisplayName,
  syncAgentboxSshConfig,
} from '@agentbox/sandbox-core';
import { ensureBoxBrowserShowingApp } from '@agentbox/sandbox-docker';
import { lifecycleHistoryFlush } from '../../(history)/lib/history-flush';
import { isSwitchingAccount } from '../../(subscriptions)/lib/account-switch';
import { clearPendingLogins } from './box-removal';
import { hubAssignPending } from './assign-pending';
import { prepareBoxTokenAccounts } from './agent-restart';
import { controlBoxCopyOf, controlBoxCopyRefusal } from './control-box-copy';
import type { ActionResult, HubBackend } from '../../../lib/boxes/backend-types';
import {
  boxResumed,
  errMsg,
  findOrHydrateBox,
  providerForBox,
  reapStoreState,
  type BoxBackendDeps,
  type HydrateFn,
} from './box-access';

// Cosmetic rename-label cap — mirrors the CLI's --set-name cap and parseRenameBox.
const DISPLAY_NAME_MAX = 60;

const SWITCHING_REFUSAL = 'the box is switching accounts; try again when the switch is done';

async function runLifecycle(
  id: string,
  op: (box: BoxRecord, provider: Provider) => Promise<void>,
  hydrate?: HydrateFn,
): Promise<ActionResult> {
  try {
    const box = await findOrHydrateBox(id, hydrate);
    if (!box) return { ok: false, error: `box ${id} not found`, refused: true };
    if (isSwitchingAccount(box.id)) {
      return { ok: false, error: SWITCHING_REFUSAL, refused: true };
    }
    const provider = await providerForBox(box);
    await op(box, provider);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Keep `~/.agentbox/ssh/config` in sync after a hub-initiated resume, so boxes
 * created/resumed through the hub get the same `ssh <box>` alias the CLI writes
 * (a Hetzner box's public IP can change across pause/resume). Best-effort and
 * gated by `ssh.autoConfig`; the hub runs on the host, so it can write the file.
 */
async function hubWriteSshConfig(box: BoxRecord, provider: Provider): Promise<void> {
  try {
    const cfg = await loadEffectiveConfig(box.workspacePath);
    await autoWriteSshConfig(box, provider, cfg.effective.ssh.autoConfig, (m) =>
      console.warn(`[hub] ${m}`),
    );
  } catch (err) {
    console.warn(`[hub] ssh-config write for ${box.name} failed: ${errMsg(err)}`);
  }
}

/**
 * Before its agent runs again: a token account switched onto while the box was
 * stopped gets approved in it now. Best effort: a failure is logged, the start
 * stands (the agent then asks about the key, as before).
 */
async function readyTokenAccounts(box: BoxRecord, provider: Provider): Promise<void> {
  try {
    await prepareBoxTokenAccounts(provider, box);
  } catch (err) {
    console.warn(`[hub] ${box.name}: could not ready its token account: ${errMsg(err)}`);
  }
}

export function createLifecycleBackend(
  deps: BoxBackendDeps & { flushHistoryBefore: ReturnType<typeof lifecycleHistoryFlush> },
): Pick<HubBackend, 'start' | 'pause' | 'resume' | 'stop' | 'screen' | 'destroy' | 'rename'> {
  const { handle, hydrate, flushHistoryBefore } = deps;
  return {
    start: (id) =>
      runLifecycle(
        id,
        async (box, provider) => {
          // The box's *compute* lifecycle: docker `start` rejects a paused
          // container, so probe first. No-op when already running (idempotent).
          // Restoring the agent's tmux session is deliberately NOT done here — it
          // is box IO (read per-box session pointers, relaunch a detached tmux
          // over exec) that lives on the direct IO plane. The CLI layers
          // `restoreAgentSessions` on after this returns; a hub-UI/tray start
          // brings the box up and the agent resumes on next attach.
          const state = await provider.probeState(box);
          if (state !== 'running') {
            if (state === 'paused') {
              await provider.resume(box);
              boxResumed(box);
            } else await provider.start(box);
            // Refresh the box's SSH-config alias now it's back online (IP may have changed).
            await hubWriteSshConfig(box, provider);
          }
          // Before anything runs its agent again (the CLI's session restore,
          // an attach): a login a removal could not reach goes now.
          await clearPendingLogins(box, provider);
          await readyTokenAccounts(box, provider);
        },
        hydrate,
      ),
    pause: (id) =>
      runLifecycle(
        id,
        async (box, provider) => {
          await flushHistoryBefore(box, provider, 'pause');
          await provider.pause(box);
        },
        hydrate,
      ),
    resume: (id) =>
      runLifecycle(
        id,
        async (box, provider) => {
          await provider.resume(box);
          boxResumed(box);
          // Refresh the box's SSH-config alias now it's back online (IP may have changed).
          await hubWriteSshConfig(box, provider);
          // A resumed snapshot may bring back an agent holding that login: it goes too.
          await clearPendingLogins(box, provider);
          await readyTokenAccounts(box, provider);
        },
        hydrate,
      ),
    stop: (id) =>
      runLifecycle(
        id,
        async (box, provider) => {
          await flushHistoryBefore(box, provider, 'stop');
          await provider.stop(box);
          // Its hub-placement MCP sessions upstream (a destroy is caught by the
          // proxy's sweep, which closes a box that is no longer registered).
          globalThis.__AGENTBOX_HUB_MCP_PROXY?.proxy.closeBox(box.id);
        },
        hydrate,
      ),
    screen: (id) =>
      runLifecycle(
        id,
        async (box, provider) => {
          // The open-VNC prep step: mirror `agentbox screen` so the viewer shows
          // the box's web app, not a blank X desktop. Browser-launch failures are
          // logged, not thrown — the viewer URL still works without it.
          if ((box.provider ?? 'docker') === 'docker') {
            const br = await ensureBoxBrowserShowingApp(box, provider);
            if (!br.up)
              console.warn(
                `[hub] screen ${box.name}: in-box browser failed: ${br.reason ?? 'unknown'}`,
              );
          } else {
            const br = await openWebAppOnVncScreen(box, provider);
            if (!br.opened && br.reason && br.reason !== 'no web service') {
              console.warn(`[hub] screen ${box.name}: in-box browser failed: ${br.reason}`);
            }
          }
        },
        hydrate,
      ),
    async destroy(id, opts): Promise<ActionResult> {
      // A synthetic `job:` box is a failed create with no real container — "destroy"
      // it by clearing its queue manifest (what the tray/UI Dismiss action hits).
      if (id.startsWith('job:')) {
        // Mirror runLifecycle's contract: a thrown fs error becomes { ok:false, error }.
        try {
          const jobId = id.slice('job:'.length);
          const job = await readJob(jobId);
          if (!job) return { ok: true }; // already gone — idempotent
          if (job.status !== 'failed' && job.status !== 'cancelled' && job.status !== 'done') {
            return { ok: false, error: 'box is still being created; dismiss is not available yet' };
          }
          await deleteJob(jobId);
          return { ok: true };
        } catch (err) {
          return { ok: false, error: errMsg(err) };
        }
      }
      // `hydrate` reverse-adopts a registration-only box (PC-created / worker-
      // created whose temp clone was cleaned) so `provider.destroy` tears down the
      // REAL cloud resource — not just a state reap.
      const box = await findOrHydrateBox(id, hydrate);
      if (box && isSwitchingAccount(box.id)) return { ok: false, error: SWITCHING_REFUSAL };
      const owner = box ? controlBoxCopyOf(box, isControlBoxProcess()) : null;
      if (box && owner) {
        // This machine's copy goes either way: the box is the control box's, and
        // a copy of one it already destroyed could otherwise never be removed.
        await removeBoxRecord(box.id).catch(() => false);
        await reapStoreState(handle, id);
        await syncAgentboxSshConfig().catch(() => {});
        return { ok: false, error: controlBoxCopyRefusal(box.name, owner) };
      }
      if (!box) {
        // Nothing under this id to tear down. Reap any dangling Store registration
        // + custody so it stops showing, but report `not found` — we did NOT
        // confirm a teardown, so a caller must not drop a local record on the
        // strength of this (a box unknown here may be a docker box the caller
        // should retry on its own local hub, or a stale record to drop only with an
        // explicit `--force`).
        await reapStoreState(handle, id);
        return { ok: false, error: `box ${id} not found` };
      }
      try {
        const provider = await providerForBox(box);
        await flushHistoryBefore(box, provider, 'destroy');
        await provider.destroy(box, { keepSnapshot: opts?.keepSnapshot });
        // Drop the destroyed box's `~/.agentbox/ssh/config` block (regenerate from state).
        await syncAgentboxSshConfig().catch(() => {});
        // Its pending login removals (and a blocked agent) went with it.
        await dropLoginClear(box.id).catch(() => {});
        // And a reassign it never finished.
        await hubAssignPending()
          .drop(box.id)
          .catch(() => {});
      } catch (err) {
        // The provider teardown FAILED (no creds here, provider unreachable, ...).
        // The resource may still be running, so do NOT reap the registration (keep
        // the box visible + retryable) and report the failure — `{ ok: true }` here
        // would let a caller drop the only record of a live sandbox, since reaping
        // the registration alone is NOT a teardown.
        return { ok: false, error: errMsg(err) };
      }
      // Confirmed teardown — now reap the now-dead Store registration + custody
      // (idempotent; also cleans up a locally-created box's lingering registration).
      await reapStoreState(handle, id);
      return { ok: true };
    },
    async rename(id, displayName): Promise<ActionResult> {
      // Pure state mutation — no provider round-trip. Empty/blank clears the label.
      // Enforce the same 60-char cap the CLI + REST route apply here too, so a caller
      // that bypasses parseRenameBox can't
      // persist an over-long label.
      try {
        if (displayName.trim().length > DISPLAY_NAME_MAX) {
          return { ok: false, error: `name too long (max ${DISPLAY_NAME_MAX} chars)` };
        }
        const { boxes } = await readState();
        const box = boxes.find((b) => b.id === id);
        if (!box) return { ok: false, error: `box ${id} not found` };
        await setBoxDisplayName(id, displayName);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  };
}
