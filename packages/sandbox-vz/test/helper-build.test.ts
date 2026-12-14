import { cpSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GENERATED_BUILD_INFO,
  HELPER_FLAVORS,
  helperBinaryPath,
  helperBundlePath,
  helperSourceFiles,
  helperSourceHash,
  resolveHelperSourceDir,
} from '../src/index.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vzsrc-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('helper sources', () => {
  it('finds native/vz-helper in the monorepo', () => {
    const src = resolveHelperSourceDir();
    expect(src.endsWith(join('native', 'vz-helper'))).toBe(true);
    expect(helperSourceFiles(src)).toContain('main.swift');
  });

  it('hashes the same for a copy, and ignores non-source and generated files', async () => {
    const src = resolveHelperSourceDir();
    cpSync(src, dir, { recursive: true });
    const h = helperSourceHash(src);
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    expect(helperSourceHash(dir)).toBe(h);
    await writeFile(join(dir, 'README.md'), 'notes');
    await writeFile(join(dir, GENERATED_BUILD_INFO), 'let helperSourceHash = "x"');
    expect(helperSourceHash(dir)).toBe(h);
  });

  it('changes when a source or the entitlements change', async () => {
    const src = resolveHelperSourceDir();
    cpSync(src, dir, { recursive: true });
    const h = helperSourceHash(dir);
    await writeFile(join(dir, 'Extra.swift'), '// new file\n');
    const h2 = helperSourceHash(dir);
    expect(h2).not.toBe(h);
    await writeFile(join(dir, 'vz.entitlements'), '<plist/>');
    expect(helperSourceHash(dir)).not.toBe(h2);
  });

  it('changes when the bundle Info.plist or the icon drawing change', async () => {
    const src = resolveHelperSourceDir();
    cpSync(src, dir, { recursive: true });
    const h = helperSourceHash(dir);
    await writeFile(join(dir, 'Info.plist'), '<plist/>');
    const h2 = helperSourceHash(dir);
    expect(h2).not.toBe(h);
    await writeFile(join(dir, 'GuestIcon.swift'), '// another icon\n');
    expect(helperSourceHash(dir)).not.toBe(h2);
  });

  it('requires main.swift, the entitlements and Info.plist', async () => {
    await writeFile(join(dir, 'main.swift'), '');
    expect(() => helperSourceFiles(dir)).toThrow(/vz.entitlements, Info.plist$/);
  });

  it('keys one bundle per guest kind by hash under the given HOME', () => {
    expect(HELPER_FLAVORS).toEqual(['vz', 'vz-omarchy', 'vz-macos']);
    expect(helperBundlePath('0123456789abcdef', 'vz-omarchy', '/h')).toBe(
      '/h/.agentbox/vz/bin/agentbox-vz-0123456789abcdef/vz-omarchy.app',
    );
    expect(helperBinaryPath('0123456789abcdef', 'vz-macos', '/h')).toBe(
      '/h/.agentbox/vz/bin/agentbox-vz-0123456789abcdef/vz-macos.app/Contents/MacOS/agentbox-vz',
    );
  });
});
