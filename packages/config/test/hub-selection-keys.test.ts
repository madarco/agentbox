import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  loadEffectiveConfig,
  setConfigWarningSink,
  setControlPlaneUrlOverride,
} from '../src/load.js';
import { projectConfigFile } from '../src/paths.js';
import { setConfigValue } from '../src/write.js';
import { resetTempAgentboxHome } from '../../../scripts/test-home.js';

let cwd: string;

beforeEach(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), 'agentbox-cfg-hubsel-')));
});

afterEach(async () => {
  setConfigWarningSink(null);
  setControlPlaneUrlOverride(undefined);
  await rm(cwd, { recursive: true, force: true });
  await resetTempAgentboxHome();
});

describe('hub.default is user config only', () => {
  it('is read from the project user config and wins over the global one', async () => {
    await setConfigValue('global', 'hub.default', 'team', cwd);
    await setConfigValue('project', 'hub.default', 'personal', cwd);
    const loaded = await loadEffectiveConfig(cwd);
    expect(loaded.effective.hub.default).toBe('personal');
    expect(loaded.sources['hub.default']).toBe('project');
  });

  it('is ignored in agentbox.yaml, with a warning', async () => {
    await writeFile(join(cwd, 'agentbox.yaml'), 'defaults:\n  hub:\n    default: evil\n');
    const emitted: string[] = [];
    setConfigWarningSink((m) => emitted.push(m));
    const loaded = await loadEffectiveConfig(cwd);
    expect(loaded.effective.hub.default).toBe('');
    expect(
      emitted.some((m) => m.includes('hub.default') && m.includes('never agentbox.yaml')),
    ).toBe(true);
  });
});

describe('hub.active is global only', () => {
  it('is refused at project scope and ignored in the project file', async () => {
    await expect(setConfigValue('project', 'hub.active', 'x', cwd)).rejects.toThrow(/--global/);
    const path = projectConfigFile(cwd);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, 'hub:\n  active: evil\n');
    const loaded = await loadEffectiveConfig(cwd);
    expect(loaded.effective.hub.active).toBe('');
  });
});

describe('controlPlaneUrl override', () => {
  it('replaces the configured URL for this process, or clears it', async () => {
    await setConfigValue('global', 'relay.controlPlaneUrl', 'https://mine.example', cwd);
    setControlPlaneUrlOverride('https://other.example');
    let loaded = await loadEffectiveConfig(cwd);
    expect(loaded.effective.relay.controlPlaneUrl).toBe('https://other.example');
    expect(loaded.sources['relay.controlPlaneUrl']).toBe('cli');
    setControlPlaneUrlOverride(null);
    loaded = await loadEffectiveConfig(cwd);
    expect(loaded.effective.relay.controlPlaneUrl).toBeUndefined();
    setControlPlaneUrlOverride(undefined);
    loaded = await loadEffectiveConfig(cwd);
    expect(loaded.effective.relay.controlPlaneUrl).toBe('https://mine.example');
  });
});
