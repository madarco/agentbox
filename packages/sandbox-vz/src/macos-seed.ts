/**
 * The per-box seed disk of a vz-macos box: a small read-only ISO, volume `AGENTBOXSEED`, that the
 * guest's `agentbox-seed` LaunchDaemon (scripts/macos/agentbox-seed) reads at boot. The macOS
 * counterpart of the Linux NoCloud seed: a new `instance-id` makes the guest install the box's
 * SSH key and set its host names.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execa } from 'execa';

/** Fixed by scripts/macos/agentbox-seed. */
export const MACOS_SEED_VOLUME = 'AGENTBOXSEED';

export interface MacosSeedFiles {
  instanceId: string;
  /** One or more `authorized_keys` lines. */
  authorizedKeys: string;
  /** LocalHostName / HostName / ComputerName: letters, digits and hyphens. */
  hostname: string;
  user: string;
}

/** The files on the seed volume, by name. */
export function macosSeedContents(files: MacosSeedFiles): Record<string, string> {
  const line = (s: string) => `${s.trim()}\n`;
  if (!/^[A-Za-z0-9-]{1,63}$/.test(files.hostname)) {
    throw new Error(`vz-macos: host name '${files.hostname}' is not letters, digits and hyphens`);
  }
  return {
    'instance-id': line(files.instanceId),
    authorized_keys: line(files.authorizedKeys),
    hostname: line(files.hostname),
    user: line(files.user),
  };
}

/** Build the seed ISO with `hdiutil makehybrid` (part of macOS). Replaces any ISO already there. */
export async function writeMacosSeedIso(isoPath: string, files: MacosSeedFiles): Promise<void> {
  const contents = macosSeedContents(files);
  const dir = await mkdtemp(join(dirname(isoPath), '.seed-'));
  try {
    for (const [name, body] of Object.entries(contents)) {
      await writeFile(join(dir, name), body, { mode: 0o644 });
    }
    await rm(isoPath, { force: true });
    const r = await execa(
      'hdiutil',
      [
        'makehybrid',
        '-quiet',
        '-iso',
        '-joliet',
        '-default-volume-name',
        MACOS_SEED_VOLUME,
        '-o',
        isoPath,
        dir,
      ],
      { reject: false, all: true },
    );
    if (r.exitCode !== 0) {
      throw new Error(
        `vz-macos: hdiutil makehybrid failed (exit ${String(r.exitCode)}): ${(r.all ?? '').trim()}`,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
