// A project's bot backups, and staging one for a restore.
import path from 'node:path';
import { hashProjectPath, registerProject, sanitizeMnemonic } from '@agentbox/config';
import { persistentRefusal } from '@agentbox/core';
import {
  botWorkspaceRoot,
  ensureBackupGitignored,
  existingBoxRefusal,
  findAgentSpec,
  listBots,
  readState,
  resolveBotBundle,
  restoreScope,
  restoreWorkspaceDir,
  sourceBoxRunningRefusal,
  stageRestoreWorkspace,
} from '@agentbox/sandbox-core';
import { errMsg, providerForBox } from '../../(boxes)/lib/box-access';
import type {
  BotsResult,
  HubBackend,
  PrepareRestoreResult,
} from '../../../lib/boxes/backend-types';
import { resolveProjectPath } from './project-list';

export const botRestoreBackend: Pick<HubBackend, 'listBots' | 'prepareRestore'> = {
  async listBots(projectId, tenant): Promise<BotsResult> {
    const root = await resolveProjectPath(projectId, tenant);
    if (!root) return { ok: false, error: `unknown project ${projectId}` };
    try {
      // `botWorkspaceRoot`, not the raw root: a RESTORED bot's box runs on
      // `<proj>/.agentbox/bots/<bot>/workspace`, and `prepareRestore` registers
      // that directory as its own project. Looking for bundles under it would
      // find none, so the box page would report a bot that has been backed up
      // for weeks as never backed up.
      return { ok: true, bots: await listBots(botWorkspaceRoot(root)) };
    } catch (err) {
      return { ok: false, error: errMsg(err) };
    }
  },
  async prepareRestore(projectId, input, tenant): Promise<PrepareRestoreResult> {
    try {
      const root = await resolveProjectPath(projectId, tenant);
      if (!root) return { ok: false, error: `unknown project ${projectId}` };
      const bot = input.bot.trim();
      if (bot.length === 0 || bot.includes('/') || bot === '.' || bot === '..') {
        return { ok: false, error: 'bot must be a single path segment' };
      }
      // Same normalization as `listBots` and the destination below — all three
      // must agree, or a restore resolves a bundle from one tree and stages it
      // into another.
      const botsRoot = botWorkspaceRoot(root);
      const bundle = await resolveBotBundle(botsRoot, bot, input.stamp?.trim() || undefined);
      // A bundle with no state half restores a workspace and a FRESH identity,
      // which is what clone already does and is not what this route promises.
      // Refused by name rather than half-delivered.
      if (restoreScope(bundle) === 'workspace') {
        return {
          ok: false,
          error:
            `${bundle.dir} captured no agent state — there is no identity in it to restore. ` +
            `Use POST /boxes/{id}/clone to start a fresh bot from these files.`,
        };
      }
      const declared = bundle.manifest.agent;
      const agent = declared ? findAgentSpec(declared)?.id : undefined;
      if (!agent) {
        return {
          ok: false,
          error:
            `${bundle.dir} holds ${declared ?? 'unknown'} state, and this hub has no such agent ` +
            `installed — install it (\`agentbox agent add\`) and try again`,
        };
      }

      // Absolute by contract, like clone's `into`: this process's cwd is
      // wherever the hub daemon was started and has nothing to do with the
      // caller's.
      const rawInto = input.into?.trim();
      if (rawInto !== undefined && rawInto.length > 0 && !path.isAbsolute(rawInto)) {
        return { ok: false, error: `into must be an absolute path (got "${rawInto}")` };
      }
      const workspace = rawInto
        ? path.normalize(rawInto)
        : restoreWorkspaceDir(botsRoot, bundle.bot);

      // Both refusals run BEFORE the copy, so a rejected restore leaves the
      // filesystem exactly as it found it — `force` must never be able to
      // clobber a live box's workspace on its way to being refused.
      const boxes = (await readState().catch(() => null))?.boxes ?? [];
      const source = boxes.find((b) => b.id === bundle.manifest.boxId);
      if (source && !input.force) {
        let live: string | null = null;
        try {
          live = await (await providerForBox(source)).probeState(source);
        } catch {
          live = null; // unprobeable is the normal case for a box that is gone
        }
        // Client-NEUTRAL wording (the shared default). Every API client sees
        // this string, and the tray offers no force control at all — naming a
        // checkbox there would point at nothing. "Stop or destroy it" is the
        // instruction that works everywhere.
        const refusal = sourceBoxRunningRefusal(source, live, bundle.bot);
        if (refusal) return { ok: false, error: refusal };
      }
      // Gated on `force` like the running-source check above it. It was not,
      // which made the API's own "force overrides both" a lie and left the web
      // UI with no way past a destination its previous attempt had staged.
      if (!input.force) {
        const occupant = boxes.find((b) => (b.projectRoot ?? b.workspacePath) === workspace);
        const occupied = existingBoxRefusal(occupant, workspace, 'set a different destination');
        if (occupied) return { ok: false, error: occupied };
      }

      const staged = await stageRestoreWorkspace({
        bundle,
        workspaceDir: workspace,
        ...(input.force ? { force: true } : {}),
      });

      const name = sanitizeMnemonic(input.name?.trim() || bundle.bot);
      const provider = input.provider ?? bundle.manifest.provider ?? 'docker';
      // A bot is an always-on box, and a restored one is the same bot. Refused
      // here rather than in the worker so a capped provider fails the request
      // instead of leaving a failed create job behind.
      const persistent = input.persistent ?? true;
      if (persistent) {
        const refusal = persistentRefusal(provider);
        if (refusal) return { ok: false, error: refusal };
      }

      // The staged dir is its own project, so the create below resolves it by
      // id and never by a client-supplied path.
      await registerProject(workspace);
      if (!rawInto) await ensureBackupGitignored(botsRoot).catch(() => false);

      return {
        ok: true,
        projectId: hashProjectPath(workspace),
        workspace,
        bundleDir: bundle.dir,
        name,
        provider,
        bot: bundle.bot,
        stamp: bundle.stamp,
        files: staged.files,
        agent,
        persistent,
      };
    } catch (err) {
      return { ok: false, error: errMsg(err) };
    }
  },
};
