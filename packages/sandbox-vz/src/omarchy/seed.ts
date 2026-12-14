/**
 * Seed disks for Omarchy: the `cidata` drive of the unattended install, and the per-box seed the
 * base's `agentbox-seed.service` reads at boot (scripts/omarchy/agentbox-seed). Omarchy has no
 * cloud-init, so the box seed is plain files, one value each, on an ISO labelled `agentbox`.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execa } from 'execa';

/** Volume label the seed unit looks for. */
export const BOX_SEED_LABEL = 'agentbox';

export type IsoFiles = Record<string, string>;

/** Writes `files` to an ISO labelled `label`; injectable so unit tests need no `hdiutil`. */
export type WriteIso = (isoPath: string, label: string, files: IsoFiles) => Promise<void>;

/** `hdiutil makehybrid` (part of macOS): ISO 9660 + Joliet, so names and the label keep case. */
export const writeLabelledIso: WriteIso = async (isoPath, label, files) => {
  const dir = await mkdtemp(join(dirname(isoPath), '.seed-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`vz: bad seed file name '${name}'`);
      await writeFile(join(dir, name), content, { mode: 0o600 });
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
        label,
        '-o',
        isoPath,
        dir,
      ],
      { reject: false, all: true },
    );
    if (r.exitCode !== 0) {
      throw new Error(
        `vz: hdiutil makehybrid failed (exit ${String(r.exitCode)}): ${(r.all ?? '').trim()}`,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

export interface BoxSeedOptions {
  /** New per box (and per checkpoint clone): the seed unit applies a seed once per instance. */
  instanceId: string;
  /** The guest's DHCP host name; unique per box, the address lookup matches on it. */
  hostname: string;
  boxName: string;
  pubkey: string;
  boxEnv?: Record<string, string>;
}

/** The files of a box seed, as agentbox-seed reads them. */
export function boxSeedFiles(opts: BoxSeedOptions): IsoFiles {
  const oneLine = (v: string) => v.replace(/[\r\n]/g, ' ').trim();
  const files: IsoFiles = {
    'instance-id': `${oneLine(opts.instanceId)}\n`,
    hostname: `${oneLine(opts.hostname)}\n`,
    'box-name': `${oneLine(opts.boxName)}\n`,
    authorized_keys: `${oneLine(opts.pubkey)}\n`,
  };
  const env = Object.entries(opts.boxEnv ?? {});
  if (env.length > 0) files['box.env'] = env.map(([k, v]) => `${k}=${v}\n`).join('');
  return files;
}
