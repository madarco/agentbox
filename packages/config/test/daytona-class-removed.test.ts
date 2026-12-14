import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseUserConfig } from '../src/parse.js';
import { setConfigValue } from '../src/write.js';
import { UserConfigError } from '../src/types.js';
import { resetTempAgentboxHome } from '../../../scripts/test-home.js';

/**
 * `box.daytonaClass` is gone with Daytona v2 (docs/plans/daytona-v2-plan.md):
 * an old config still loads, with a warning that says why, not "typo".
 */
let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'agentbox-daytona-class-'));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
  await resetTempAgentboxHome();
});

describe('box.daytonaClass', () => {
  it('a line left in a config.yaml is ignored with a removal warning', () => {
    const warnings: string[] = [];
    const out = parseUserConfig('box:\n  daytonaClass: linux-vm\n  daytonaRegion: us\n', '<test>', {
      onWarning: (m) => warnings.push(m),
    });
    expect(out.box).toEqual({ daytonaRegion: 'us' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^<test>\.box\.daytonaClass was removed — ignored: Daytona v2/);
  });

  it('`config set box.daytonaClass` explains the removal', async () => {
    const err = await setConfigValue('global', 'box.daytonaClass', 'linux-vm', cwd, {
      raw: true,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserConfigError);
    expect((err as Error).message).toMatch(/^box\.daytonaClass was removed: Daytona v2/);
  });
});

describe('unsetting a removed key', () => {
  it('`config unset box.daytonaClass` is accepted (the warning says to delete it)', async () => {
    const { unsetConfigValue } = await import('../src/write.js');
    await expect(unsetConfigValue('global', 'box.daytonaClass', cwd)).resolves.toMatchObject({
      existed: false,
    });
  });
});
