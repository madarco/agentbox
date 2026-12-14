/**
 * Daytona cloud checkpoints.
 *
 * A checkpoint is a Daytona v2 image captured from the running box
 * (`captureImage`, filesystem only). The capture is live, so the box keeps its
 * processes and needs no reconnect; a box created from it boots fresh, at any
 * size.
 *
 * Overrides the generic cloud checkpoint (`makeCloudCheckpoint`) for one
 * reason: the Daytona-side name carries a nonce, while the user-facing
 * checkpoint name stays whatever they typed. Daytona refuses a name that is
 * still taken, and `checkpoint rm <name>` followed by a re-create of the same
 * name must not collide with the image being deleted. The manifest maps one
 * name to the other.
 */
import type { BoxRecord, ProviderCheckpoint } from '@agentbox/core';
import {
  cloudSnapshotName,
  currentCloudBaseFingerprint,
  listCloudCheckpoints,
  removeCloudCheckpointDir,
  resolveCloudCheckpoint,
  writeCloudCheckpointManifest,
  checkpointScopeOf,
} from '@agentbox/sandbox-cloud';
import { readCliStamp } from '@agentbox/sandbox-core';
import { daytonaBackend } from './backend.js';
import { isDaytonaConflict } from './retry.js';

const BACKEND_NAME = 'daytona';

export function makeDaytonaCheckpoint(): ProviderCheckpoint {
  return {
    async create(box: BoxRecord, name: string) {
      const scope = checkpointScopeOf(box);
      if (!scope) {
        throw new Error(
          'cloud checkpoint requires the box to have a project root (run `agentbox checkpoint` from inside the project)',
        );
      }
      const sandboxId = box.cloud?.sandboxId;
      if (!sandboxId) {
        throw new Error(`daytona box ${box.name} has no sandboxId — record is malformed`);
      }
      const handle = { sandboxId, sandboxClass: box.cloud?.sandboxClass };
      // Unique per capture — see the name-reuse note above.
      const snapshotName = `${cloudSnapshotName(scope, name)}-${Math.floor(Date.now() / 1000).toString(36)}`;

      // A live capture: the box keeps running, so there is nothing to reconnect.
      await daytonaBackend.createSnapshot!(handle, snapshotName);

      const info = await writeCloudCheckpointManifest(scope, BACKEND_NAME, name, {
        snapshotName,
        sourceBoxId: box.id,
        sourceBoxName: box.name,
        baseProvider: BACKEND_NAME,
        baseFingerprint: currentCloudBaseFingerprint(BACKEND_NAME),
        cliVersion: readCliStamp().cliVersion,
        // Advisory: lets a restore into a box built for a different agent say
        // so. Absent on boxes created before per-agent selection.
        ...(box.agents ? { agents: box.agents } : {}),
      });
      return { ref: info.name };
    },

    async list(projectRoot: string) {
      const entries = await listCloudCheckpoints(projectRoot, BACKEND_NAME);
      return entries.map((e) => ({ ref: e.name, createdAt: e.manifest.createdAt }));
    },

    async remove(projectRoot: string, ref: string) {
      const entry = await resolveCloudCheckpoint(projectRoot, BACKEND_NAME, ref);
      if (!entry) return;
      try {
        await daytonaBackend.deleteSnapshot?.(entry.manifest.snapshotName);
      } catch (err) {
        // Keep the manifest: dropping it would orphan an image that bills for
        // storage with nothing pointing at it. A gone image is already success
        // (deleteSnapshot treats "not found" as deleted).
        if (isDaytonaConflict(err)) {
          throw new Error(
            `checkpoint '${ref}' is still used by a box created from it. Destroy that box, ` +
              'then run `agentbox checkpoint rm` again.',
          );
        }
        throw err;
      }
      await removeCloudCheckpointDir(projectRoot, BACKEND_NAME, ref);
    },
  };
}
