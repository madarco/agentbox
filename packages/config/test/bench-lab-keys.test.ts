import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadEffectiveConfig } from '../src/load.js';
import { coerceFromString, parseUserConfig } from '../src/parse.js';
import { setConfigValue, setConfigValues } from '../src/write.js';
import { resetTempAgentboxHome } from '../../../scripts/test-home.js';

let tmpCwd: string;

beforeEach(async () => {
  tmpCwd = await realpath(await mkdtemp(join(tmpdir(), 'agentbox-cfg-lab-')));
});

afterEach(async () => {
  await rm(tmpCwd, { recursive: true, force: true });
  await resetTempAgentboxHome();
});

describe('bench.lab keys', () => {
  it('default to an unscheduled standard matrix at 03 UTC', async () => {
    const c = await loadEffectiveConfig(tmpCwd);
    expect(c.effective.bench.lab).toEqual({
      matrix: 'standard',
      concurrency: 4,
      perProvider: 2,
      retentionDays: 400,
      schedule: 'off',
      at: 3,
      endpoint: 'https://agent-box.sh/api/bench/lab',
      role: 'auto',
    });
  });

  it('refuses an hour outside 0-23 and a zero concurrency, from a string and from YAML', async () => {
    expect(coerceFromString('bench.lab.at', '23')).toBe(23);
    expect(() => coerceFromString('bench.lab.at', '24')).toThrow(/from 0 to 23/);
    expect(() => coerceFromString('bench.lab.concurrency', '0')).toThrow(/at least 1/);
    expect(() => parseUserConfig('bench:\n  lab:\n    at: -1\n', 'x.yaml')).toThrow(/from 0 to 23/);
    await expect(
      setConfigValue('global', 'bench.lab.at', '99', tmpCwd, { raw: true }),
    ).rejects.toThrow(/from 0 to 23/);
  });

  it('setConfigValues writes the schedule and its hour in one go', async () => {
    await setConfigValues(
      'global',
      [
        { key: 'bench.lab.schedule', value: 'monthly' },
        { key: 'bench.lab.at', value: 5 },
      ],
      tmpCwd,
    );
    const c = await loadEffectiveConfig(tmpCwd);
    expect(c.layers.global.values.bench?.lab).toEqual({ schedule: 'monthly', at: 5 });
    // An invalid pair writes neither.
    await expect(
      setConfigValues(
        'global',
        [
          { key: 'bench.lab.schedule', value: 'daily' },
          { key: 'bench.lab.at', value: 30 },
        ],
        tmpCwd,
      ),
    ).rejects.toThrow(/from 0 to 23/);
    const after = await loadEffectiveConfig(tmpCwd);
    expect(after.layers.global.values.bench?.lab).toEqual({ schedule: 'monthly', at: 5 });
  });
});
