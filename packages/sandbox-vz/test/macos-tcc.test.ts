import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  grantScreenSharingOnDisk,
  missingScreenSharingGrants,
  parseAttachedImage,
  screenSharingGrantSql,
  type CommandRunner,
} from '../src/macos-tcc.js';

const ATTACHED = JSON.stringify({
  'system-entities': [
    { 'content-hint': 'GUID_partition_scheme', 'dev-entry': 'disk4' },
    { 'content-hint': 'Apple_APFS_Container', 'dev-entry': 'disk5' },
    { 'content-hint': 'Apple_APFS_Volume', 'dev-entry': 'disk5s1', role: 'Preboot' },
    { 'content-hint': 'Apple_APFS_Container', 'dev-entry': 'disk7' },
    { 'content-hint': 'Apple_APFS_Volume', 'dev-entry': 'disk7s1', role: 'System' },
    { 'content-hint': 'Apple_APFS_Volume', 'dev-entry': 'disk7s5', role: 'Data' },
  ],
});

describe('screen sharing TCC grant', () => {
  let dir = '';
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = '';
  });

  it('grants both services to the agent with its code requirement', () => {
    const sql = screenSharingGrantSql();
    expect(sql).toMatch(/^BEGIN;/);
    expect(sql).toContain("'kTCCServiceScreenCapture', 'com.apple.screensharing.agent', 0, 2, 4");
    expect(sql).toContain("'kTCCServicePostEvent', 'com.apple.screensharing.agent', 0, 2, 4");
    expect(sql).toContain("X'fade0c00");
  });

  it('reads the grant back', () => {
    expect(
      missingScreenSharingGrants('kTCCServicePostEvent|2\nkTCCServiceScreenCapture|2\n'),
    ).toEqual([]);
    expect(missingScreenSharingGrants('kTCCServiceScreenCapture|0\n')).toEqual([
      'kTCCServiceScreenCapture',
      'kTCCServicePostEvent',
    ]);
  });

  it('finds the image disk and its Data volume', () => {
    expect(parseAttachedImage(ATTACHED)).toEqual({ whole: 'disk4', data: 'disk7s5' });
    expect(() => parseAttachedImage(JSON.stringify({ 'system-entities': [] }))).toThrow(
      /no whole-disk device/,
    );
  });

  function fakeRunner(fail?: string): { run: CommandRunner; calls: string[] } {
    const calls: string[] = [];
    const run: CommandRunner = async (cmd, args) => {
      const line = `${cmd} ${args.join(' ')}`;
      calls.push(line);
      if (fail && line.includes(fail)) return { exitCode: 1, stdout: '', stderr: 'boom' };
      if (cmd === 'plutil') return { exitCode: 0, stdout: ATTACHED, stderr: '' };
      if (cmd === 'sqlite3' && args.length > 1) {
        return {
          exitCode: 0,
          stdout: 'kTCCServicePostEvent|2\nkTCCServiceScreenCapture|2\n',
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    return { run, calls };
  }

  it('mounts the Data volume, writes, checks, and releases the image', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vz-tcc-'));
    const { run, calls } = fakeRunner();
    await grantScreenSharingOnDisk('/x/disk.raw', dir, run);
    const mp = join(dir, 'data-volume');
    expect(calls).toEqual([
      'diskutil image attach --noMount --nobrowse --plist /x/disk.raw',
      'plutil -convert json -o - -',
      `diskutil mount -mountOptions nobrowse -mountPoint ${mp} disk7s5`,
      `sqlite3 ${mp}/Library/Application Support/com.apple.TCC/TCC.db`,
      expect.stringMatching(/^sqlite3 .*TCC\.db SELECT/),
      `diskutil unmount ${mp}`,
      'diskutil eject disk4',
    ]);
    expect(await readdir(dir)).toEqual([]);
  });

  it('ejects the image when the write fails', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vz-tcc-'));
    const { run, calls } = fakeRunner('TCC.db');
    await expect(grantScreenSharingOnDisk('/x/disk.raw', dir, run)).rejects.toThrow(
      /writing the Screen Sharing grant failed/,
    );
    expect(calls.slice(-2)).toEqual([
      `diskutil unmount ${join(dir, 'data-volume')}`,
      'diskutil eject disk4',
    ]);
  });
});
