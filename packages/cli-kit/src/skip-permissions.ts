/**
 * The "skip permission prompts" injection, as a mechanism with no agent in it.
 *
 * A box is an isolated sandbox, so auto-accepting tool use removes friction the
 * box already makes safe — hence the per-agent config key defaults to on (see
 * BUILT_IN_DEFAULTS in @agentbox/config).
 *
 * Applied at the command layer (where the effective config is resolved) to the
 * arg array that flows to BOTH the docker session start (`start<Agent>Session`)
 * and the cloud attach (`extraArgs` -> `buildCloudAttachInnerCommand`), so one
 * call covers every provider.
 *
 * WHICH flag, and which user args count as "the user already decided", is data
 * that belongs to the agent: it lives on that agent's runtime
 * (`AgentRuntime.skipPermissions`), which is `null` for an agent that has no
 * such flag at all — OpenCode. Nothing here knows an agent's name, so a new
 * agent supplies a rule and gets this behavior with no edit to this file.
 */

import type { EffectiveConfig } from '@agentbox/config';
import type { AgentRuntime } from './agent-contract.js';

/** One agent's bypass flag and the user args that mean "don't inject". */
export interface SkipPermissionsRule {
  /** The flag to prepend. */
  readonly flag: string;
  /**
   * Args that already govern the same surface. Their presence means the user
   * made an explicit choice, which always wins over the config default.
   */
  readonly conflictingArgs: readonly string[];
}

/**
 * Prepend `rule.flag` unless the user already passed something that governs the
 * same surface, or the config disabled it.
 */
export function applySkipPermissions(
  args: string[],
  rule: SkipPermissionsRule,
  enabled: boolean,
): string[] {
  if (!enabled) return args;
  const conflicting = new Set(rule.conflictingArgs);
  // Match both `--permission-mode plan` and `--permission-mode=plan` — the flag
  // name is everything before the first `=` when the user uses inline syntax.
  const hasConflict = args.some((a) => {
    const eq = a.indexOf('=');
    return conflicting.has(eq === -1 ? a : a.slice(0, eq));
  });
  if (hasConflict) return args;
  return [rule.flag, ...args];
}

/**
 * `args` with the agent's skip-permissions flag decided for a RELAUNCH of an
 * existing box: the box's create-time choice (`BoxRecord.skipPermissions`)
 * when it recorded one, else the config. `explicit` (a flag the user passed on
 * this command) wins over both. Without the box's choice a box created with
 * `--no-dangerously-skip-permissions` came back from a stop with the bypass on.
 *
 * The agent's Remote Control flag (`runtime.remoteControlFlag`) is decided the
 * same way: `explicitRemoteControl` (`--[no-]remote-control` on this command),
 * else the box's `remoteControl`, else the config. It rides
 * `skipPermissions.apply`, the one hook every launch path runs.
 */
export function applyRelaunchSkipPermissions(
  runtime: Pick<AgentRuntime, 'skipPermissions' | 'cliOverrides' | 'remoteControlFlag'>,
  args: string[],
  cfg: EffectiveConfig,
  box: { skipPermissions?: Record<string, boolean>; remoteControl?: Record<string, boolean> },
  agent: string,
  explicit?: boolean,
  explicitRemoteControl?: boolean,
): string[] {
  if (!runtime.skipPermissions) return args;
  const choice = explicit ?? box.skipPermissions?.[agent];
  const rc = runtime.remoteControlFlag
    ? (explicitRemoteControl ?? box.remoteControl?.[agent])
    : undefined;
  if (typeof choice !== 'boolean' && typeof rc !== 'boolean') {
    return runtime.skipPermissions.apply(args, cfg);
  }
  const over = runtime.cliOverrides({
    ...(typeof choice === 'boolean' ? { skipPermissions: choice } : {}),
    ...(typeof rc === 'boolean' ? { agentOptions: { remoteControl: rc } } : {}),
  }) as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...(cfg as unknown as Record<string, unknown>) };
  for (const [section, value] of Object.entries(over)) {
    const base = merged[section];
    merged[section] =
      base && typeof base === 'object' && value && typeof value === 'object'
        ? { ...(base as object), ...(value as object) }
        : value;
  }
  return runtime.skipPermissions.apply(args, merged as unknown as EffectiveConfig);
}

/**
 * Whether a launch's final argv carries the agent's Remote Control flag: `true`
 * or nothing (undefined). Only "on" is recorded, so a box created without it
 * still follows `<agent>.remoteControl` when the user sets it later.
 */
export function launchedWithRemoteControl(
  runtime: Pick<AgentRuntime, 'remoteControlFlag'>,
  args: readonly string[],
): true | undefined {
  const flag = runtime.remoteControlFlag;
  return flag && args.includes(flag) ? true : undefined;
}

/** Whether a launch's final argv carries the agent's skip-permissions flag. */
export function launchedWithSkipPermissions(
  runtime: Pick<AgentRuntime, 'skipPermissions' | 'cliOverrides'>,
  args: readonly string[],
): boolean | undefined {
  const rule = runtime.skipPermissions;
  if (!rule) return undefined;
  if (args.includes(rule.flag)) return true;
  // The rule with the bypass forced on adds nothing only when the user chose a
  // mode of their own (`--yolo`, `--permission-mode ...`), which may or may not
  // bypass: record nothing then, and leave restarts to the config.
  const forcedOn = runtime.cliOverrides({ skipPermissions: true }) as unknown as EffectiveConfig;
  return rule.apply([...args], forcedOn).includes(rule.flag) ? false : undefined;
}
