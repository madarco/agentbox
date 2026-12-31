// Restart a box's agent session on the hub, resuming its conversation: the hub
// twin of `restoreAgentSessions({restoreOnly, force})` in apps/cli, which the
// hub cannot import. Used after an account switch (hub settings 3c), when the
// running session holds the old account's env.
import { reportLoginRefused } from './login-refused';
import { loadEffectiveConfig } from '@agentbox/config';
import { isDefaultAccount, type BoxRecord, type Provider } from '@agentbox/core';
import { applyRelaunchSkipPermissions, loadAgentCliModule } from '@agentbox/agent-modules';
import { startDetachedCloudAgent } from '@agentbox/sandbox-cloud';
import { resolveAgentSpec, runModelAuthIngest } from '@agentbox/sandbox-core';

/**
 * Make a running box's config take each pasted token its agents run on (see
 * `AgentRuntime.prepareTokenAccount`): after an account switch, and on every
 * start and resume, since a switch made while the box was stopped could not
 * reach it. A login account is left alone by the agent's own hook.
 */
export async function prepareBoxTokenAccounts(
  provider: Provider,
  box: BoxRecord,
  only?: { agent: string; account: string },
): Promise<void> {
  const pairs = only ? [[only.agent, only.account] as const] : Object.entries(box.accounts ?? {});
  for (const [agent, account] of pairs) {
    if (isDefaultAccount(account)) continue;
    const mod = await loadAgentCliModule(agent).catch(() => null);
    await mod?.runtime.prepareTokenAccount?.({ provider, box, account });
  }
}

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** End the box's `agent` session, so a running agent drops the login it holds in memory. */
export async function stopBoxAgentSession(
  provider: Provider,
  box: BoxRecord,
  agent: string,
): Promise<void> {
  const mod = await loadAgentCliModule(agent).catch(() => null);
  const cfg = await loadEffectiveConfig(box.workspacePath).catch(() => null);
  const sessionName =
    mod && cfg ? mod.runtime.sessionNameOf(cfg.effective) : resolveAgentSpec(agent).sessionName;
  const r = await provider.exec(
    box,
    ['bash', '-lc', `tmux kill-session -t ${q(sessionName)} 2>/dev/null || true`],
    { user: 'vscode' },
  );
  if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `exit ${String(r.exitCode)}`);
}

export async function restartBoxAgent(
  provider: Provider,
  box: BoxRecord,
  agent: string,
): Promise<void> {
  const mod = await loadAgentCliModule(agent);
  if (!mod) throw new Error(`this hub cannot start ${agent} sessions`);
  const { runtime } = mod;
  const cfg = await loadEffectiveConfig(box.workspacePath).catch(() => null);
  const sessionName = cfg
    ? runtime.sessionNameOf(cfg.effective)
    : resolveAgentSpec(agent).sessionName;
  const execRead = async (script: string): Promise<string> => {
    try {
      const r = await provider.exec(box, ['bash', '-lc', script], { user: 'vscode' });
      return r.exitCode === 0 ? r.stdout.trim() : '';
    } catch {
      return '';
    }
  };

  // Read the session to resume BEFORE the kill: ctl clears an agent's pointer
  // when it sees the tmux session end, so a read after it could find nothing
  // and start a fresh conversation.
  const resume = runtime.resume ? await runtime.resume.resumeArgs(execRead) : null;

  await provider
    .exec(box, ['bash', '-lc', `tmux kill-session -t ${q(sessionName)} 2>/dev/null || true`], {
      user: 'vscode',
    })
    .catch(() => undefined);

  let args = resume ?? [];
  if (cfg) args = applyRelaunchSkipPermissions(runtime, args, cfg.effective, box, agent);

  if ((box.provider ?? 'docker') === 'docker') {
    if ((box.borrowedCredentials ?? []).length > 0) {
      await runModelAuthIngest(resolveAgentSpec(agent), async (argv) => {
        const r = await provider.exec(box, argv, { user: 'vscode' });
        return { exitCode: r.exitCode ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
      });
    }
    await runtime.startSession({
      container: box.container,
      args,
      sessionName,
      boxName: box.name,
      workspacePath: box.workspacePath,
    });
    return;
  }
  try {
    await startDetachedCloudAgent({ provider, box, binary: agent, sessionName, extraArgs: args });
  } catch (err) {
    await reportLoginRefused(err, box);
    throw err;
  }
}
