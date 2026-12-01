// Capturing a box as a project checkpoint (docker commit / cloud snapshot), on
// whichever hub owns the box: its store, credentials and running box live there.
import {
  defaultCheckpointConfigKey,
  findProjectRoot,
  loadEffectiveConfig,
  setConfigValue,
} from '@agentbox/config';
import { isRefusalError } from '@agentbox/core';
import { clearRelayNotice, createCheckpoint, setRelayNotice } from '@agentbox/sandbox-docker';
import { repoCheckpoints } from '../../(projects)/lib/repo-checkpoints';
import { setDefaultCheckpointRefusal } from '../../(subscriptions)/lib/accounts';
import type { CheckpointCreateResult, HubBackend } from '../../../lib/boxes/backend-types';
import { ensureBoxRunning, errMsg, resolveBoxProvider, type BoxBackendDeps } from './box-access';

/** Footer warning shown in attached sessions while a checkpoint runs. */
const CHECKPOINT_NOTICE = 'Checkpoint in progress — the box will be unresponsive for a moment';
/** Longer than the relay's checkpoint RPC timeout so a stale notice self-clears. */
const CHECKPOINT_NOTICE_TTL_MS = 660_000;

export function createBoxCheckpointBackend({
  hydrate,
}: BoxBackendDeps): Pick<HubBackend, 'createCheckpoint'> {
  return {
    async createCheckpoint(id, opts): Promise<CheckpointCreateResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found`, refused: true };
        const { box, provider } = rp;
        const providerName = box.provider ?? 'docker';
        // A box on a named LLM account carries that account's login in its
        // filesystem (cloud) — making it every new box's default would hand the
        // account to boxes that never chose it (llm-accounts Phase 3).
        const refusal = opts.setDefault ? setDefaultCheckpointRefusal(box) : null;
        if (refusal) return { ok: false, error: refusal, refused: true };
        await ensureBoxRunning(provider, box);
        const projectRoot = box.projectRoot ?? (await findProjectRoot(box.workspacePath)).root;

        // Warn attached sessions the box is about to freeze (docker commit / a
        // pausing cloud snapshot). Best-effort — a null id means the relay is
        // unreachable and there is nothing to clear.
        const noticeId = await setRelayNotice(
          box.id,
          'checkpoint',
          CHECKPOINT_NOTICE,
          CHECKPOINT_NOTICE_TTL_MS,
        ).catch(() => null);
        try {
          if (providerName === 'docker') {
            const cfg = await loadEffectiveConfig(projectRoot);
            const info = await createCheckpoint({
              box,
              projectRoot,
              name: opts.name,
              merged: opts.merged === true,
              setDefault: opts.setDefault === true,
              replace: opts.replace === true,
              maxLayers: cfg.effective.checkpoint.maxLayers,
              onLog: (line) => console.log(`[hub] ${line}`),
            });
            return {
              ok: true,
              name: info.name,
              kind: info.manifest.type,
              ref: info.name,
              provider: 'docker',
              dir: info.dir,
              setDefaultKey: opts.setDefault ? 'box.defaultCheckpointDocker' : undefined,
            };
          }
          if (!provider.checkpoint) {
            return {
              ok: false,
              error: `provider '${providerName}' doesn't support checkpoints`,
              refused: true,
            };
          }
          const name = opts.name ?? `${box.name}-${String(Date.now()).slice(-6)}`;
          // When this becomes the project default, save the box's agent login(s)
          // back to the host BEFORE the (possibly pausing) snapshot, so the next
          // box seeded from it inherits them. Best-effort — never blocks capture.
          if (opts.setDefault && provider.extractAgentCredentials) {
            await provider.extractAgentCredentials(box).catch(() => []);
          }
          // A worker-built box files its checkpoint under its repo, not under the
          // clone it was built from (docs/hub-checkpoints-plan.md).
          const byRepo = await repoCheckpoints.captureWorkerBox(
            box,
            providerName,
            opts.setDefault === true,
            (b) => provider.checkpoint!.create(b, name),
          );
          if (byRepo) {
            const { ref, ...where } = byRepo;
            return { ok: true, name: ref, kind: 'snapshot', ref, provider: providerName, ...where };
          }
          const result = await provider.checkpoint.create(box, name);
          let setDefaultKey: string | undefined;
          if (opts.setDefault) {
            setDefaultKey = defaultCheckpointConfigKey(providerName);
            await setConfigValue('project', setDefaultKey, result.ref, projectRoot);
          }
          return {
            ok: true,
            name: result.ref,
            kind: 'snapshot',
            ref: result.ref,
            provider: providerName,
            setDefaultKey,
          };
        } finally {
          if (noticeId) await clearRelayNotice(box.id, noticeId).catch(() => {});
        }
      } catch (err) {
        // A provider that cannot checkpoint (or a box without a project root)
        // refuses: not a lifecycle failure.
        return isRefusalError(err)
          ? { ok: false, error: errMsg(err), refused: true }
          : { ok: false, error: errMsg(err) };
      }
    },
  };
}
