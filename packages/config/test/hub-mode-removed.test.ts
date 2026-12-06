import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseUserConfig } from '../src/parse.js';
import { setConfigValue } from '../src/write.js';
import { UserConfigError } from '../src/types.js';
import { resetTempAgentboxHome } from '../../../scripts/test-home.js';

/**
 * `hub.mode` is gone (docs/plans/local-hub-exception-plan.md, Phase 3): docker is
 * offered whenever an engine is present, with or without a control box. Setting
 * it is refused like any unknown key, and a line left in a config.yaml is
 * ignored with the usual warning.
 */
let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'agentbox-hub-mode-'));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
  await resetTempAgentboxHome();
});

describe('hub.mode', () => {
  it.each(['thin', 'local', 'auto'])('`config set hub.mode %s` is an unknown key', async (v) => {
    const err = await setConfigValue('global', 'hub.mode', v, cwd, { raw: true }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UserConfigError);
    expect((err as Error).message).toBe('unknown key "hub.mode"');
  });

  it('a hub.mode line left in a config.yaml is ignored with a warning', () => {
    const warnings: string[] = [];
    const out = parseUserConfig('hub:\n  mode: local\n  gitAuth: gh\n', '<test>', {
      onWarning: (m) => warnings.push(m),
    });
    expect(out.hub).toEqual({ gitAuth: 'gh' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toBe(
      '<test>.hub: unknown key "mode" — ignored (typo, or set by a newer agentbox)',
    );
  });
});
