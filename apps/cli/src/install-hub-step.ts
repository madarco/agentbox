/**
 * The setup wizard's hub step (docs/plans/multi-hub-plan.md): keep the hub this
 * machine uses, switch to another registered one, connect to an existing hub, or
 * create one. Connecting and creating run the real `agentbox hub login` /
 * `agentbox hub setup` as child commands, so the wizard never reimplements them.
 */
import { execa } from 'execa';
import { log, select, text } from '@agentbox/cli-kit';
import { setConfigValue } from '@agentbox/config';
import { hubNameError, LOCAL_HUB_NAME, suggestHubName } from '@agentbox/sandbox-core';

type HubStepChoice =
  | { kind: 'keep' }
  | { kind: 'use'; name: string }
  | { kind: 'connect' }
  | { kind: 'create' };

/** Run `agentbox <args>` with this terminal, as the same CLI build. */
async function runAgentbox(args: string[]): Promise<boolean> {
  const entry = process.argv[1];
  if (!entry) return false;
  const r = await execa(process.execPath, [entry, ...args], { stdio: 'inherit', reject: false });
  return r.exitCode === 0;
}

function describeHub(h: { name: string; url: string; onThisMachine: boolean }): string {
  if (h.name === LOCAL_HUB_NAME) {
    return process.platform === 'darwin' ? "this Mac's hub" : "this computer's hub";
  }
  return `${h.name} (${h.url})`;
}

export async function runHubInstallStep(opts: { yes: boolean }): Promise<void> {
  if (opts.yes) return;
  const { resolveAllHubTargets } = await import('./control-plane/hub-targets.js');
  const hubs = await resolveAllHubTargets().catch(() => []);
  const current = hubs.find((h) => h.active);
  const options: Parameters<typeof select<HubStepChoice>>[0]['options'] = [
    {
      value: { kind: 'keep' },
      label: current
        ? `Keep ${describeHub(current)}`
        : `Use ${process.platform === 'darwin' ? "this Mac's" : "this computer's"} hub`,
    },
    ...hubs
      .filter((h) => !h.active)
      .map((h) => ({
        value: { kind: 'use' as const, name: h.name },
        label: `Use ${describeHub(h)}`,
      })),
    {
      value: { kind: 'connect' },
      label: 'Connect to an existing hub',
      hint: 'a hub someone already runs; you sign in from the browser',
    },
    {
      value: { kind: 'create' },
      label: 'Create a hub on a server',
      hint: 'keeps boxes running when this computer is off',
    },
  ];
  const choice = await select<HubStepChoice>({
    message: 'Which hub should run your boxes?',
    initialValue: options[0]!.value,
    options,
  });

  if (choice.kind === 'keep') return;
  if (choice.kind === 'use') {
    await setConfigValue('global', 'hub.active', choice.name, process.cwd());
    log.success(`Using ${choice.name}. Switch any time with \`agentbox hub use <name>\`.`);
    return;
  }
  if (choice.kind === 'create') {
    if (!(await runAgentbox(['hub', 'setup']))) {
      log.warn('The hub was not created. Run `agentbox hub setup` when you are ready.');
    }
    return;
  }
  const url = (
    await text({
      message: 'Hub URL',
      placeholder: 'https://hub.example.com',
      validate: (v) =>
        /^https?:\/\/\S+$/i.test(v ?? '') ? undefined : 'Enter a URL that starts with https://',
    })
  ).trim();
  const name = (
    await text({
      message: 'Name for this hub',
      initialValue: suggestHubName(url),
      validate: (v) => hubNameError(v ?? '') ?? undefined,
    })
  ).trim();
  if (!(await runAgentbox(['hub', 'login', url, '--name', name]))) {
    log.warn(`Not signed in. Retry with \`agentbox hub login ${url} --name ${name}\`.`);
  }
}
