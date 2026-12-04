import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadEffectiveConfig, loadGlobalConfigValues } from '../src/load.js';
import { projectConfigFile } from '../src/paths.js';
import { setConfigValue, setConfigValues, unsetConfigValue } from '../src/write.js';
import { resetTempAgentboxHome } from '../../../scripts/test-home.js';

// A `globalOnly` key (hub.signInLinks) governs the machine: neither a project
// config nor an agentbox.yaml `defaults:` block may turn it on, whatever folder
// the reader runs in.

let cwd: string;

beforeEach(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), 'agentbox-cfg-global-only-')));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
  await resetTempAgentboxHome();
});

describe('globalOnly keys', () => {
  it('refuse a project-scope write', async () => {
    await expect(setConfigValue('project', 'hub.signInLinks', true, cwd)).rejects.toThrow(
      /global config only/,
    );
    await expect(
      setConfigValues('project', [{ key: 'hub.signInLinks', value: true }], cwd),
    ).rejects.toThrow(/global config only/);
  });

  it('ignore a project config value, with a warning', async () => {
    const path = projectConfigFile(cwd);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, 'schema: 1\nhub:\n  signInLinks: true\n');
    const loaded = await loadEffectiveConfig(cwd);
    expect(loaded.effective.hub.signInLinks).toBe(false);
    expect(loaded.sources['hub.signInLinks']).toBe('default');
    expect(loaded.warnings.join('\n')).toMatch(
      /hub.signInLinks is read from the global config only/,
    );
  });

  it('ignore an agentbox.yaml defaults value', async () => {
    await writeFile(join(cwd, 'agentbox.yaml'), 'defaults:\n  hub:\n    signInLinks: true\n');
    const loaded = await loadEffectiveConfig(cwd);
    expect(loaded.effective.hub.signInLinks).toBe(false);
  });

  it('are read from the global file, and loadGlobalConfigValues sees only that file', async () => {
    await setConfigValue('global', 'hub.signInLinks', true, cwd);
    expect((await loadEffectiveConfig(cwd)).effective.hub.signInLinks).toBe(true);
    expect((await loadGlobalConfigValues()).hub?.signInLinks).toBe(true);
  });
});

describe('stamped keys', () => {
  it('every write of hub.signInLinks records when, in the same file', async () => {
    const before = Date.now();
    await setConfigValue('global', 'hub.signInLinks', true, cwd);
    const first = (await loadGlobalConfigValues()).hub?.signInLinksSince;
    expect(Date.parse(first!)).toBeGreaterThanOrEqual(before - 1000);
    await new Promise((r) => setTimeout(r, 5));
    await setConfigValues('global', [{ key: 'hub.signInLinks', value: false }], cwd);
    const second = (await loadGlobalConfigValues()).hub?.signInLinksSince;
    expect(Date.parse(second!)).toBeGreaterThan(Date.parse(first!));
    await new Promise((r) => setTimeout(r, 5));
    await unsetConfigValue('global', 'hub.signInLinks', cwd);
    expect(Date.parse((await loadGlobalConfigValues()).hub!.signInLinksSince!)).toBeGreaterThan(
      Date.parse(second!),
    );
  });
});

describe('stamps stay in the global file', () => {
  it('unsetting hub.signInLinks at project scope writes no stamp there', async () => {
    const path = projectConfigFile(cwd);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, 'schema: 1\nhub:\n  signInLinks: true\n');
    const r = await unsetConfigValue('project', 'hub.signInLinks', cwd);
    expect(r.existed).toBe(true);
    const body = await readFile(path, 'utf8');
    expect(body).not.toMatch(/signInLinksSince/);
    const loaded = await loadEffectiveConfig(cwd);
    expect(loaded.warnings.join('\n')).not.toMatch(/hub\.signInLinks/);
    expect((await loadGlobalConfigValues()).hub?.signInLinksSince).toBeUndefined();
  });
});
