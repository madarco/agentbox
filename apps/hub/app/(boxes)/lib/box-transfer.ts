// Moving a box's files: upload from the host, a bot backup, and a clone's export.
// The same shared concerns the CLI uses, so every client gets the same operation.
import os from 'node:os';
import path from 'node:path';
import { hashProjectPath, registerProject, sanitizeMnemonic } from '@agentbox/config';
import { IDENTITY_RULE_SET, persistentRefusal } from '@agentbox/core';
import {
  BOTS_DIR_REL,
  backupAgentState,
  botWorkspaceRoot,
  clonePerBoxCarryRefusal,
  ensureBackupGitignored,
  exportBoxWorkspace,
  linkLatest,
  prepareBackupDir,
  pruneBackups,
  resolveBackupTarget,
  resolvePerBoxCarry,
  serviceAgentForBox,
  uploadWorkspaceToBox,
  writeBackupManifest,
} from '@agentbox/sandbox-core';
import type {
  BackupBoxResult,
  HubBackend,
  PrepareCloneResult,
  UploadBoxResult,
} from '../../../lib/boxes/backend-types';
import { ensureBoxRunning, errMsg, resolveBoxProvider, type BoxBackendDeps } from './box-access';
import { cloneCarryOpts } from './clone-carry';
import { renderCloneIdentity } from './clone-render';

export function createBoxTransferBackend({
  hydrate,
}: BoxBackendDeps): Pick<HubBackend, 'uploadBox' | 'backupBox' | 'prepareClone'> {
  return {
    async uploadBox(id, opts): Promise<UploadBoxResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        await ensureBoxRunning(rp.provider, rp.box);
        const result = await uploadWorkspaceToBox({
          provider: rp.provider,
          box: rp.box,
          all: opts?.all,
          onLog: (line) => {
            console.log(`[hub] ${line}`);
          },
        });
        return {
          ok: true,
          mode: result.mode,
          copied: result.copied,
          conflicts: result.conflicts,
        };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
    async backupBox(id, input): Promise<BackupBoxResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        // Resolved BEFORE the box is started: a bad `name`/`keep`/`agent`
        // should cost nothing, and a paused box should not be woken to be told
        // its request was invalid.
        const target = resolveBackupTarget(rp.box, {
          ...(input?.name !== undefined ? { name: input.name } : {}),
          ...(input?.keep !== undefined ? { keep: input.keep } : {}),
          ...(input?.agent !== undefined ? { agent: input.agent } : {}),
        });
        await ensureBoxRunning(rp.provider, rp.box);
        await prepareBackupDir(target);

        // `dropAgentScaffolding: false` is what separates this from a clone.
        // Clone drops what the new bot regenerates for itself; a backup must
        // reproduce the bot it captured, scaffolding the user edited included.
        const exported = await exportBoxWorkspace({
          provider: rp.provider,
          box: rp.box,
          destDir: target.workspaceDir,
          dropAgentScaffolding: false,
          ...(input?.all ? { all: true } : {}),
          onLog: (line) => {
            console.log(`[hub] ${line}`);
          },
        });

        // Best-effort, exactly as the CLI's `runBackup` is: a box whose agent
        // cannot be reached still leaves a usable workspace bundle, and the
        // manifest says `state: false` so a restore knows before it starts.
        let state = false;
        let databases: string[] | undefined;
        if (target.agent) {
          const transport = rp.provider.syncTransport?.(rp.box);
          if (!transport) {
            console.warn(
              `[hub] provider ${rp.box.provider ?? 'docker'} cannot read agent state; workspace only`,
            );
          } else {
            try {
              const r = await backupAgentState({
                agent: target.agent,
                transport,
                destDir: path.join(target.dir, 'state'),
              });
              state = true;
              databases = r.databases;
            } catch (err) {
              console.warn(`[hub] could not capture ${target.agent} state: ${errMsg(err)}`);
            }
          }
        }

        await writeBackupManifest(target.dir, {
          version: 1,
          stamp: target.stamp,
          bot: target.bot,
          boxId: rp.box.id,
          boxName: rp.box.name,
          provider: rp.box.provider ?? 'docker',
          ...(target.agent ? { agent: target.agent } : {}),
          state,
          ...(databases && databases.length > 0 ? { databases } : {}),
          ...(input?.all ? { all: true } : {}),
        });
        await linkLatest(target.projectRoot, target.bot, target.stamp);
        const pruned = await pruneBackups(target.projectRoot, target.bot, target.keep);
        const wroteGitignore = await ensureBackupGitignored(target.projectRoot);

        return {
          ok: true,
          bot: target.bot,
          stamp: target.stamp,
          dir: target.dir,
          ...(target.agent ? { agent: target.agent } : {}),
          state,
          ...(databases && databases.length > 0 ? { databases } : {}),
          files: exported.files,
          pruned,
          wroteGitignore,
        };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },

    async prepareClone(id, input): Promise<PrepareCloneResult> {
      try {
        const rp = await resolveBoxProvider(id, hydrate);
        if (!rp) return { ok: false, error: `box ${id} not found` };
        await ensureBoxRunning(rp.provider, rp.box);
        const name = sanitizeMnemonic(input?.name?.trim() || `${rp.box.name}-clone`);
        // `into` is ABSOLUTE by contract — `parseCloneBox` refuses anything else,
        // because this process's cwd is wherever the hub daemon happened to be
        // started and has nothing to do with the caller's. `normalize` only
        // tidies `..`/duplicate separators; it never consults a cwd.
        const rawInto = input?.into?.trim();
        if (rawInto !== undefined && rawInto.length > 0 && !path.isAbsolute(rawInto)) {
          return { ok: false, error: `into must be an absolute path (got "${rawInto}")` };
        }
        // Decision 7: a bot spawned from a project lives beside its template,
        // under the project's own (gitignored, never-seeded) `.agentbox/bots/`.
        // Only a box with no project root falls back to the home dir.
        const workspace = rawInto
          ? path.normalize(rawInto)
          : rp.box.projectRoot
            ? path.join(botWorkspaceRoot(rp.box.projectRoot), BOTS_DIR_REL, name, 'workspace')
            : path.join(os.homedir(), '.agentbox', 'clones', name);
        const provider = input?.provider ?? rp.box.provider ?? 'docker';
        // An always-on source gives an always-on clone unless the caller says
        // otherwise — a clone of a service box is the same kind of thing the
        // source is. Refuse here rather than in the worker so a capped provider
        // fails the request instead of leaving a failed create job behind.
        const persistent = input?.persistent ?? (rp.box.persistent === true ? true : undefined);
        if (persistent) {
          const refusal = persistentRefusal(provider);
          if (refusal) return { ok: false, error: refusal };
        }
        // A SERVICE agent (a bot) is what the box IS, so its clone runs the same
        // agent: an agentless copy of an openclaw workspace is not a second bot,
        // it is a directory. A TUI agent keeps the historical `agent: 'none'` —
        // there is no identity to reproduce, and `agentbox claude <box>` adds it.
        const sourceSpec = serviceAgentForBox(rp.box);
        const agent = sourceSpec?.id;
        // What the EXPORT is scoped by is a different question: a coding-agent
        // box has no service spec, and leaving this undefined would fall back to
        // every agent's drop list and take `AGENTS.md` / `USER.md` -- the
        // project's own instructions -- out of a claude box's clone.
        const boxAgent = sourceSpec?.id ?? rp.box.lastAgent ?? rp.box.agents?.[0];

        // Before the export, so a refusal leaves NOTHING behind: no directory,
        // no registered project, no box. The per-box secrets are what make the
        // clone a separate bot rather than a second copy of the source's
        // identity, so a missing one is a refusal even when the spec marked it
        // optional (which only ever covers a first box, with nobody to collide
        // with).
        const perBox = await resolvePerBoxCarry(sourceSpec, { boxName: name });
        const secretsRefusal = clonePerBoxCarryRefusal(perBox.missing, name);
        if (secretsRefusal) return { ok: false, error: secretsRefusal };

        const exported = await exportBoxWorkspace({
          provider: rp.provider,
          box: rp.box,
          destDir: workspace,
          all: input?.all,
          ...(boxAgent ? { agent: boxAgent } : {}),
          onLog: (line) => {
            console.log(`[hub] ${line}`);
          },
        });
        // The identity half: the source bot's name still appears in the files it
        // wrote about itself, and they were just copied verbatim.
        const renderPaths = sourceSpec?.clone?.render ?? [];
        if (renderPaths.length > 0) {
          const r = await renderCloneIdentity({
            dir: workspace,
            paths: renderPaths,
            boxName: name,
            onLog: (line) => {
              console.log(`[hub] ${line}`);
            },
          });
          if (r.rendered.length > 0) {
            console.log(`[hub] rendered ${r.rendered.join(', ')} for ${name}`);
          } else if (!r.hadRules) {
            console.log(
              `[hub] no "${IDENTITY_RULE_SET}" rule-set in agentbox.yaml — ` +
                `${renderPaths.join(', ')} copied as-is; the bot writes one with /agentbox-identity`,
            );
          }
        }
        // The clone's workspace dir is its own project: register it so the
        // create below can resolve it by id (never by a client-supplied path).
        await registerProject(workspace);
        // A bot's tree lives under the project's `.agentbox/`, which must never
        // reach the repo — the same entry `download --backup` writes.
        if (!rawInto && rp.box.projectRoot) {
          await ensureBackupGitignored(botWorkspaceRoot(rp.box.projectRoot)).catch(() => false);
        }
        return {
          ok: true,
          projectId: hashProjectPath(workspace),
          workspace,
          name,
          provider,
          files: exported.files,
          ...(agent ? { agent } : {}),
          ...(persistent !== undefined ? { persistent } : {}),
          sourceBoxId: rp.box.id,
          carried: cloneCarryOpts(rp.box, provider),
        };
      } catch (err) {
        return { ok: false, error: errMsg(err) };
      }
    },
  };
}
