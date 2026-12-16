/**
 * `agentbox hub ls | add | rm | rename | use`: the hubs this machine knows and
 * which one the CLI and the tray talk to (docs/plans/multi-hub-plan.md).
 */
import { Command } from 'commander';
import { log } from '@clack/prompts';
import { loadEffectiveConfig, setConfigValue, unsetConfigValue } from '@agentbox/config';
import {
  deviceCredentialFor,
  findHubByName,
  hubNameError,
  LOCAL_HUB_NAME,
  normalizeHubUrl,
  registerHub,
  removeDeviceCredential,
  renameHub,
  unregisterHub,
} from '@agentbox/sandbox-core';
import { handleLifecycleError } from './_errors.js';

interface HubRow {
  name: string;
  url: string;
  selected: boolean;
  controlBox: boolean;
  signedIn: boolean;
  onThisMachine: boolean;
}

const SOURCE_LABEL: Record<string, string> = {
  flag: '--hub',
  project: 'hub.default (project)',
  global: 'hub.default (global)',
  active: 'hub.active',
  'control-box': "this machine's control box",
  default: 'default',
};

async function rows(): Promise<{ rows: HubRow[]; why: string }> {
  const { resolveAllHubTargets } = await import('../control-plane/hub-targets.js');
  const { appliedHubChoice } = await import('../control-plane/hub-selection.js');
  const entries = await resolveAllHubTargets();
  const choice = appliedHubChoice();
  return {
    rows: entries.map((e) => ({
      name: e.name,
      url: e.url,
      selected: e.active,
      controlBox: e.controlBox,
      signedIn: e.token.length > 0,
      onThisMachine: e.onThisMachine,
    })),
    why: choice ? (SOURCE_LABEL[choice.source] ?? choice.source) : 'default',
  };
}

const lsSub = new Command('ls')
  .alias('list')
  .description('List the hubs this machine knows and which one commands talk to')
  .option('--json', 'emit [{ name, url, selected, controlBox, signedIn, onThisMachine }]')
  .action(async (opts: { json?: boolean }) => {
    try {
      const { rows: list, why } = await rows();
      if (opts.json) {
        process.stdout.write(JSON.stringify(list) + '\n');
        return;
      }
      const width = Math.max(4, ...list.map((r) => r.name.length));
      for (const r of list) {
        const notes = [
          r.controlBox ? 'control box' : '',
          r.name !== LOCAL_HUB_NAME && !r.signedIn ? 'not signed in' : '',
        ].filter(Boolean);
        process.stdout.write(
          `${r.selected ? '*' : ' '} ${r.name.padEnd(width)}  ${r.url}${notes.length ? `  (${notes.join(', ')})` : ''}\n`,
        );
      }
      process.stdout.write(`\n* selected by ${why}. Switch with \`agentbox hub use <name>\`.\n`);
    } catch (err) {
      handleLifecycleError(err);
    }
  });

const addSub = new Command('add')
  .description('Register a remote hub under a name (then sign in with `agentbox hub login <name>`)')
  .argument('<name>', 'a short name: lowercase letters, digits and dashes')
  .argument('<url>', 'the hub URL, e.g. https://hub.example.com')
  .action((name: string, url: string) => {
    try {
      if (!/^https?:\/\//i.test(url)) throw new Error(`not a hub URL: ${url}`);
      const err = hubNameError(name);
      if (err) throw new Error(err);
      const existing = findHubByName(name);
      if (existing && existing.url !== normalizeHubUrl(url)) {
        throw new Error(`a hub named ${name} already exists (${existing.url})`);
      }
      const hub = registerHub(url, name);
      log.success(`Added ${hub.name} (${hub.url}). Sign in: agentbox hub login ${hub.name}`);
    } catch (err) {
      handleLifecycleError(err);
    }
  });

const rmSub = new Command('rm')
  .alias('remove')
  .description("Forget a registered hub and this machine's device token for it")
  .argument('<name>', 'the hub name, from `agentbox hub ls`')
  .action(async (name: string) => {
    try {
      if (name === LOCAL_HUB_NAME)
        throw new Error("can't remove `local`, it is this computer's own hub");
      const { knownHubs } = await import('../control-plane/hub-selection.js');
      const hub = (await knownHubs()).find((h) => h.name === name);
      if (!hub) throw new Error(`no hub named ${name}`);
      if (hub.controlBox) {
        throw new Error(
          `${name} is this computer's control box. Run \`agentbox hub unset-url\` first.`,
        );
      }
      const cred = deviceCredentialFor(hub.url);
      if (cred) {
        const { revokeDeviceToken } = await import('./hub-devices.js');
        await revokeDeviceToken(cred);
      }
      unregisterHub(name);
      removeDeviceCredential(undefined, hub.url);
      await clearSelectionsNaming(name);
      log.success(`Removed ${name}. Boxes on it keep running; add it again to reach them.`);
    } catch (err) {
      handleLifecycleError(err);
    }
  });

const renameSub = new Command('rename')
  .description('Rename a registered hub')
  .argument('<old>', 'the current name')
  .argument('<new>', 'the new name')
  .action(async (from: string, to: string) => {
    try {
      const { knownHubs } = await import('../control-plane/hub-selection.js');
      const known = (await knownHubs()).find((h) => h.name === from);
      // The control box listed under its implicit name is registered on rename.
      if (known && !findHubByName(from)) registerHub(known.url, to);
      else renameHub(from, to);
      await clearSelectionsNaming(from, to);
      log.success(`Renamed ${from} to ${to}.`);
    } catch (err) {
      handleLifecycleError(err);
    }
  });

/** Point (or clear) `hub.active` / this project's `hub.default` that named `name`. */
async function clearSelectionsNaming(name: string, renamedTo?: string): Promise<void> {
  const cfg = await loadEffectiveConfig(process.cwd());
  const fix = async (scope: 'global' | 'project', key: string, value: string | undefined) => {
    if (value !== name) return;
    if (renamedTo) await setConfigValue(scope, key, renamedTo, process.cwd());
    else await unsetConfigValue(scope, key, process.cwd());
  };
  await fix('global', 'hub.active', cfg.layers.global.values.hub?.active);
  await fix('global', 'hub.default', cfg.layers.global.values.hub?.default);
  await fix('project', 'hub.default', cfg.layers.project.values.hub?.default);
}

const useSub = new Command('use')
  .description(
    "Choose the hub that commands and the menu-bar app talk to (sets hub.active, or with --project this project's hub.default)",
  )
  .argument('[name]', '`local` or a hub name from `agentbox hub ls`')
  .option('--project', "set this project's hub.default instead of the machine's hub.active")
  .option('--clear', 'remove the setting instead (back to the default)')
  .action(async (name: string | undefined, opts: { project?: boolean; clear?: boolean }) => {
    try {
      const key = opts.project ? 'hub.default' : 'hub.active';
      const scope = opts.project ? 'project' : 'global';
      if (opts.clear) {
        if (name) throw new Error('pass a name or --clear, not both');
        const { existed } = await unsetConfigValue(scope, key, process.cwd());
        log.success(existed ? `Cleared ${key}.` : `${key} was not set.`);
        return;
      }
      if (!name) throw new Error('name a hub (see `agentbox hub ls`), or pass --clear');
      if (name !== LOCAL_HUB_NAME) {
        const { knownHubs } = await import('../control-plane/hub-selection.js');
        const known = await knownHubs();
        if (!known.some((h) => h.name === name)) {
          throw new Error(
            `no hub named ${name}; known: ${[LOCAL_HUB_NAME, ...known.map((h) => h.name)].join(', ')}`,
          );
        }
      }
      await setConfigValue(scope, key, name, process.cwd());
      log.success(
        opts.project
          ? `This project now uses ${name} (hub.default).`
          : `Commands and the menu-bar app now use ${name} (hub.active).`,
      );
      if (!opts.project) {
        const cfg = await loadEffectiveConfig(process.cwd());
        const pinned = cfg.layers.global.values.hub?.default;
        if (pinned && pinned !== name) {
          log.warn(
            `hub.default (${pinned}) still comes first. To use ${name}, run \`agentbox config unset --global hub.default\`.`,
          );
        }
      }
    } catch (err) {
      handleLifecycleError(err);
    }
  });

export const hubRegistrySubcommands = [lsSub, addSub, rmSub, renameSub, useSub] as const;
