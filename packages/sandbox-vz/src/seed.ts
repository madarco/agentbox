/**
 * NoCloud seeds for vz guests: `meta-data`, `user-data` and `network-config` on an ISO labelled
 * `cidata`, which cloud-init reads at boot.
 *
 * Every box gets a fresh `instance-id` together with its fresh MAC and machine identifier
 * (plan §3.1): a new MAC with the base's instance-id leaves the guest with no network, because the
 * base's netplan matches the old MAC. `dhcp-identifier: mac` makes bootpd key the lease on the
 * MAC rather than on a DUID derived from /etc/machine-id, so the helper's MAC lookup works too.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execa } from 'execa';

export interface SeedFiles {
  metaData: string;
  userData: string;
  networkConfig: string;
}

export interface MetaDataOptions {
  instanceId: string;
  hostname: string;
}

export function metaData(opts: MetaDataOptions): string {
  return `instance-id: ${opts.instanceId}\nlocal-hostname: ${opts.hostname}\n`;
}

/** Any virtio NIC, DHCP keyed on the MAC. */
export function networkConfig(): string {
  return [
    'version: 2',
    'ethernets:',
    '  primary:',
    '    match:',
    '      name: "en*"',
    '    dhcp4: true',
    '    dhcp-identifier: mac',
    '',
  ].join('\n');
}

/**
 * The builder VM of a bake: root logs in with the bake key and install-box.sh creates `vscode`.
 * `users:` lists only root, so the image's default `ubuntu` user (UID 1000) is never created and
 * the script can give UID 1000 to `vscode`.
 */
export function builderUserData(pubkey: string): string {
  return [
    '#cloud-config',
    '# AgentBox vz bake VM: root runs install-box.sh, then the disk becomes the base.',
    'disable_root: false',
    'ssh_pwauth: false',
    'chpasswd:',
    '  expire: false',
    'users:',
    '  - name: root',
    '    lock_passwd: true',
    '    ssh_authorized_keys:',
    `      - ${yamlString(pubkey.trim())}`,
    'package_update: false',
    'package_upgrade: false',
    '',
  ].join('\n');
}

export interface BoxUserDataOptions {
  pubkey: string;
  boxName: string;
  /** Lines for /etc/agentbox/box.env (KEY=VALUE, sourced by the box's login shell). */
  boxEnv?: Record<string, string>;
}

/** A box booted from the base: `vscode` exists already, this adds its per-box key. */
export function boxUserData(opts: BoxUserDataOptions): string {
  const lines = [
    '#cloud-config',
    `# AgentBox vz box '${opts.boxName.replace(/[\r\n]/g, ' ')}'`,
    'disable_root: true',
    'ssh_pwauth: false',
    'chpasswd:',
    '  expire: false',
    'users:',
    '  - name: vscode',
    '    lock_passwd: true',
    '    sudo: ALL=(ALL) NOPASSWD:ALL',
    '    ssh_authorized_keys:',
    `      - ${yamlString(opts.pubkey.trim())}`,
    'write_files:',
    '  - path: /etc/hosts',
    '    append: true',
    `    content: ${yamlString(`127.0.0.1 ${opts.boxName}.localhost\n`)}`,
  ];
  const env = Object.entries(opts.boxEnv ?? {});
  if (env.length > 0) {
    lines.push(
      '  - path: /etc/agentbox/box.env',
      '    permissions: "0644"',
      `    content: ${yamlString(env.map(([k, v]) => `${k}=${v}\n`).join(''))}`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

/** A YAML double-quoted scalar; JSON string escaping is valid YAML. */
function yamlString(v: string): string {
  return JSON.stringify(v);
}

/**
 * Write the seed files to a temp dir next to `isoPath` and build the ISO with
 * `hdiutil makehybrid` (part of macOS). Replaces any ISO already there.
 */
export async function writeSeedIso(isoPath: string, files: SeedFiles): Promise<void> {
  const dir = await mkdtemp(join(dirname(isoPath), '.seed-'));
  try {
    await writeFile(join(dir, 'meta-data'), files.metaData, { mode: 0o600 });
    await writeFile(join(dir, 'user-data'), files.userData, { mode: 0o600 });
    await writeFile(join(dir, 'network-config'), files.networkConfig, { mode: 0o600 });
    await rm(isoPath, { force: true });
    const r = await execa(
      'hdiutil',
      [
        'makehybrid',
        '-quiet',
        '-iso',
        '-joliet',
        '-default-volume-name',
        'cidata',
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
}
