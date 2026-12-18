import { describe, expect, it } from 'vitest';
import type { AgentCliSpec } from '@agentbox/cli-kit';
import { withSettingLaunchArgs } from '../src/agents/command/create-action.js';

describe('a local -i job carries the agent setting-driven launch flags', () => {
  const cfgOn = { antigravity: { remoteControl: true } } as never;
  const spec = {
    runtime: {
      settingLaunchArgs: (cfg: { antigravity?: { remoteControl?: boolean } }) =>
        cfg.antigravity?.remoteControl ? ['--remote-control'] : [],
    },
  } as unknown as Pick<AgentCliSpec, 'runtime'>;

  it('prepends them, once', () => {
    expect(withSettingLaunchArgs(spec, ['-m', 'x'], cfgOn)).toEqual([
      '--remote-control',
      '-m',
      'x',
    ]);
    expect(withSettingLaunchArgs(spec, ['--remote-control'], cfgOn)).toEqual(['--remote-control']);
    expect(withSettingLaunchArgs(spec, ['-m'], { antigravity: {} } as never)).toEqual(['-m']);
  });

  it('leaves an agent without the hook alone', () => {
    const plain = { runtime: {} } as unknown as Pick<AgentCliSpec, 'runtime'>;
    expect(withSettingLaunchArgs(plain, ['a'], cfgOn)).toEqual(['a']);
  });
});
