/**
 * Omarchy's own unattended install (plan §7): a drive labelled `cidata` carrying the files the
 * ISO's configurator would write. `omarchy-cidata-load` copies them into the live root's /root and
 * the installer runs its ordinary path, then reboots into the new disk.
 *
 * The shape is what Omarchy 4.6.0's configurator writes. Gotchas found in Phase 0: the keyboard
 * layout must be empty (`input_xkb_layout: ""`), and every install is LUKS-encrypted.
 */
import { randomBytes } from 'node:crypto';
import { randomSalt, sha512Crypt } from './sha512-crypt.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
/** The installer's ESP: 2 GiB at 1 MiB, then one LUKS + btrfs partition to the end. */
const ESP_START = MIB;
const ESP_SIZE = 2 * GIB;
/** Room left after the root partition for the backup GPT. */
const GPT_TAIL = MIB;

export interface AutoinstallOptions {
  /** Target disk size in bytes; the root partition fills it. */
  diskBytes: number;
  hostname: string;
  /** The user greetd logs in and the box runs as. */
  username: string;
  /** SHA-512 crypt hash of the user's password. */
  userPasswordHash: string;
  luksPassphrase: string;
  /** The guest's view of the target disk. */
  device?: string;
}

function size(bytes: number): Record<string, unknown> {
  return { sector_size: { unit: 'B', value: 512 }, unit: 'B', value: bytes };
}

/** `user_configuration.json`. */
export function userConfiguration(opts: AutoinstallOptions): Record<string, unknown> {
  const rootStart = ESP_START + ESP_SIZE;
  const rootSize = opts.diskBytes - rootStart - GPT_TAIL;
  if (rootSize < 16 * GIB) {
    throw new Error(`vz-omarchy: a ${String(opts.diskBytes)}-byte disk is too small to install on`);
  }
  const espId = 'ea21d3f2-82bb-49cc-ab5d-6f81ae94e18d';
  const rootId = '8c2c2b92-1070-455d-b76a-56263bab24aa';
  return {
    app_config: null,
    'archinstall-language': 'English',
    auth_config: {},
    audio_config: { audio: 'pipewire' },
    bootloader_config: { bootloader: 'Limine', uki: false, removable: false },
    custom_commands: [],
    omarchy_install: {
      input_method: 'none',
      input_xkb_layout: '',
      language: 'en',
      mode: 'full_disk',
      defer_provisioning: false,
      target_mount: '/mnt',
      boot: {
        esp_mount: '/boot',
        esp_path: '/EFI/limine',
        efi_binary: 'limine_aa64.efi',
        // The removable-media path: every box boots on fresh EFI variables, with no boot entry.
        enable_fallback: true,
      },
      storage: { kernel: 'linux-omarchy' },
    },
    disk_config: {
      config_type: 'default_layout',
      device_modifications: [
        {
          device: opts.device ?? '/dev/vda',
          wipe: true,
          partitions: [
            {
              btrfs: [],
              dev_path: null,
              flags: ['boot', 'esp'],
              fs_type: 'fat32',
              mount_options: [],
              mountpoint: '/boot',
              obj_id: espId,
              size: size(ESP_SIZE),
              start: size(ESP_START),
              status: 'create',
              type: 'primary',
            },
            {
              btrfs: [
                { mountpoint: '/', name: '@' },
                { mountpoint: '/home', name: '@home' },
                { mountpoint: '/var/log', name: '@log' },
                { mountpoint: '/var/cache/pacman/pkg', name: '@pkg' },
              ],
              dev_path: null,
              flags: [],
              fs_type: 'btrfs',
              mount_options: ['noatime', 'compress=zstd:1'],
              mountpoint: null,
              obj_id: rootId,
              size: size(rootSize),
              start: size(rootStart),
              status: 'create',
              type: 'primary',
            },
          ],
        },
      ],
      disk_encryption: {
        encryption_type: 'luks',
        lvm_volumes: [],
        iter_time: 2000,
        partitions: [rootId],
        encryption_password: opts.luksPassphrase,
      },
    },
    hostname: opts.hostname,
    kernels: ['linux-omarchy'],
    network_config: { type: 'iso' },
    ntp: true,
    parallel_downloads: 8,
    script: null,
    services: [],
    swap: true,
    timezone: 'UTC',
    locale_config: { kb_layout: 'us', sys_enc: 'UTF-8', sys_lang: 'en_US.UTF-8' },
    mirror_config: {
      custom_repositories: [],
      custom_servers: [{ url: 'https://arm-mirror.omarchy.org/$arch/$repo' }],
      mirror_regions: {},
      optional_repositories: [],
    },
    packages: ['base-devel', 'git', 'omarchy-keyring', 'omarchy-settings', 'omarchy'],
    profile_config: { gfx_driver: null, greeter: null, profile: {} },
    version: '3.0.9',
  };
}

/** `user_credentials.json`. Root gets no password: it never logs in. */
export function userCredentials(opts: AutoinstallOptions): Record<string, unknown> {
  return {
    users: [
      { enc_password: opts.userPasswordHash, groups: [], sudo: true, username: opts.username },
    ],
    encryption_password: opts.luksPassphrase,
  };
}

export interface AutoinstallSecrets {
  luksPassphrase: string;
  userPasswordHash: string;
}

/**
 * A random LUKS passphrase and a random, unrecorded user password. Neither is kept: boxes unlock
 * with a keyfile, log in over SSH with their own key, and use passwordless sudo, so no secret
 * of the base outlives the bake.
 */
export function randomAutoinstallSecrets(): AutoinstallSecrets {
  return {
    luksPassphrase: randomBytes(24).toString('base64url'),
    userPasswordHash: sha512Crypt(randomBytes(24).toString('base64url'), randomSalt()),
  };
}

/** The cidata drive's files: the configurator's pair plus the bake key for the user. */
export function cidataFiles(
  opts: AutoinstallOptions & { authorizedKey: string },
): Record<string, string> {
  return {
    'user_configuration.json': `${JSON.stringify(userConfiguration(opts), null, 2)}\n`,
    'user_credentials.json': `${JSON.stringify(userCredentials(opts), null, 2)}\n`,
    authorized_keys: `${opts.authorizedKey.trim()}\n`,
  };
}
