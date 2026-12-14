/**
 * `agentbox prepare --provider vz-omarchy`: bake the Omarchy base every vz-omarchy box clones
 * (plan §7). Three boots of one disk, each in its own sub-dir of the bake dir so each starts on
 * fresh EFI variables, as every box does:
 *
 *  1. install: the pinned ISO on USB, an empty disk, and a `cidata` drive. Omarchy's own
 *     autoinstall runs from the configurator's files and installs from the image on the ISO. Over
 *     the live ISO's root console the bake starts sshd, then waits on the install log over SSH.
 *     Once the installer has released the disk the VM is stopped, before its reboot lands on the
 *     graphical LUKS prompt.
 *  2. keyfile: the live ISO again, as the first virtio disk (the firmware boots any installed ESP
 *     before USB media). From its root shell: a keyfile in a cheap, preferred LUKS slot, added to
 *     the initramfs and named by `cryptkey=` on the kernel command line, the same drop-ins Omarchy
 *     uses for its own unattended first boot. Also the bake key for `vscode` and sshd.
 *  3. boot: the installed disk alone. It must unlock and come up with nobody at the keyboard,
 *     then runs scripts/omarchy/install-box-arch.sh as root, is generalised and powered off.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { cpus as hostCpus } from 'node:os';
import { join, resolve } from 'node:path';
import type { BakeCleanupResult, BakeResource, BakeResourceEvent, Provider } from '@agentbox/core';
import { UserFacingError } from '@agentbox/core';
import { bakedByStamp, readCliStamp, type SshTargetArgs } from '@agentbox/sandbox-core';
import type { ResolvedAsset } from '@agentbox/sandbox-hetzner';
import { VZ_DISK_GB } from '../backend.js';
import { HelperError, readHelperLogTail, type HelperClient } from '../helper-client.js';
import { helperPaths, vzBakesDir, vzBaseDir, vzHome } from '../paths.js';
import { BASE_DISK } from '../prepared-state.js';
import { defaultVzDeps, type VzDeps } from '../transport.js';
import { writeVmConfig, type VmDisk } from '../vm-config.js';
import { cidataFiles, randomAutoinstallSecrets } from './autoinstall.js';
import { OMARCHY_DISPLAY } from './flavor.js';
import { ensureOmarchyIso, OMARCHY_ISO } from './iso.js';
import { writeLabelledIso, type WriteIso } from './seed.js';
import {
  currentOmarchyBase,
  omarchyManifest,
  omarchyPreparedStatePath,
  OMARCHY_PROVIDER,
  readOmarchyPreparedState,
  resolveOmarchyAssets,
  writeOmarchyPreparedState,
  type PreparedOmarchyBase,
} from './state.js';

const BAKE_MEMORY_GB = 8;
const CONSOLE_LOGIN_MS = 3 * 60_000;
const LIVE_SSH_MS = 2 * 60_000;
const INSTALL_TIMEOUT_MS = 30 * 60_000;
const BOOT_IP_MS = 3 * 60_000;
const BOOT_SSH_MS = 3 * 60_000;
const SCRIPT_TIMEOUT_MS = 30 * 60_000;
const BAKE_DIR_KIND = 'vm';
/** Sub-dirs of a bake dir that each hold one boot's helper and EFI variables. */
const PHASE_DIRS = ['install', 'live', 'boot'] as const;
const USER = 'vscode';

export interface PrepareVzOmarchyOptions {
  name?: string;
  force?: boolean;
  agents?: string[];
  cliRuntimeRoot?: string;
  repoRoot?: string;
  onLog?: (line: string) => void;
  onResource?: (event: BakeResourceEvent) => void;
  deps?: VzDeps;
  machineId?: string | null;
  /** cidata ISO writer (tests). */
  writeIso?: WriteIso;
  isoFetchImpl?: typeof fetch;
}

export interface PrepareVzOmarchyResult {
  snapshotName: string;
  dir: string;
  baked: boolean;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function bakeCpus(): number {
  return Math.max(2, Math.min(8, Math.floor(hostCpus().length / 2)));
}

function secs(since: number): string {
  return `${String(Math.round((Date.now() - since) / 1000))} s`;
}

/** Bytes appended to `<dir>/console.log` since `from`, read on a poll until `match` hits. */
async function waitForConsole(
  dir: string,
  from: number,
  match: RegExp,
  timeoutMs: number,
): Promise<RegExpExecArray> {
  const path = helperPaths(dir).consoleLog;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await readConsole(path, from);
    const m = match.exec(text);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 500));
  }
  const tail = (await readConsole(path, from)).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').slice(-800);
  throw new Error(
    `vz-omarchy: the guest console never showed ${String(match)} within ${String(Math.round(timeoutMs / 1000))} s\n--- console ---\n${tail}`,
  );
}

async function readConsole(path: string, from: number): Promise<string> {
  const fh = await open(path, 'r').catch(() => null);
  if (!fh) return '';
  try {
    const { size } = await fh.stat();
    if (size <= from) return '';
    const buf = Buffer.alloc(size - from);
    await fh.read(buf, 0, buf.length, from);
    return buf.toString('utf8');
  } finally {
    await fh.close();
  }
}

async function consoleSize(dir: string): Promise<number> {
  return (await stat(helperPaths(dir).consoleLog).catch(() => ({ size: 0 }))).size;
}

/**
 * Log in on the live ISO's serial getty (root, no password), authorize `pubkey` for root, start
 * sshd and wait for the guest's address, which the console prints. The marker is computed by the
 * shell, so the echoed command line never matches it.
 */
async function liveRootSsh(
  dir: string,
  client: HelperClient,
  pubkey: string,
  knownHosts: string,
  identity: string,
  deps: VzDeps,
): Promise<SshTargetArgs> {
  await waitForConsole(dir, 0, /archiso login:/, CONSOLE_LOGIN_MS);
  const from = await consoleSize(dir);
  await client.console('root\n');
  await new Promise((r) => setTimeout(r, 1500));
  const line =
    `mkdir -p /root/.ssh && echo ${shellQuote(pubkey.trim())} > /root/.ssh/authorized_keys && ` +
    'chmod 600 /root/.ssh/authorized_keys && systemctl start sshd && ' +
    'until ip -4 -o addr show scope global | grep -q inet; do sleep 1; done; ' +
    "echo AGENTBOX_$((6*7))_IP=$(ip -4 -o addr show scope global | awk '{print $4}' | cut -d/ -f1 | head -n1)\n";
  await client.console(line);
  const m = await waitForConsole(dir, from, /AGENTBOX_42_IP=(\d+\.\d+\.\d+\.\d+)/, LIVE_SSH_MS);
  const target: SshTargetArgs = { host: m[1] ?? '', user: 'root', identity, knownHosts };
  if (!(await deps.ssh.waitReady(target, LIVE_SSH_MS))) {
    throw new Error(`vz-omarchy: ssh into the live ISO (${target.host}) did not come up`);
  }
  return target;
}

/** Waits for the installer, then for it to release the target. Prints `status=` and `released=`. */
const WAIT_INSTALL_SCRIPT = `
log=/var/log/omarchy-install.log
pat='installer child exited with status [0-9]+'
until [ -f "$log" ] && grep -qE "$pat" "$log"; do sleep 2; done
st=$(grep -oE "$pat" "$log" | tail -n1 | awk '{print $NF}')
echo "status=$st"
if [ "$st" = 0 ]; then
  for _ in $(seq 1 240); do mountpoint -q /mnt || break; sleep 0.25; done
  if mountpoint -q /mnt; then echo released=no; else sync; echo released=yes; fi
fi
`;

/** Streams the install log so a bake shows progress, until the installer exits. */
const TAIL_INSTALL_SCRIPT = `
log=/var/log/omarchy-install.log
until [ -f "$log" ]; do sleep 1; done
tail -n +1 -F "$log" 2>/dev/null &
t=$!
until grep -qE 'installer child exited with status [0-9]+' "$log"; do sleep 2; done
sleep 1
kill $t 2>/dev/null
`;

/**
 * Run in the live ISO as root (phase 2). Argument 1: the bake public key. The LUKS passphrase
 * comes on a 0600 file, never on a command line.
 */
export const KEYFILE_SCRIPT = `#!/bin/bash
set -euo pipefail
pubkey="$1"
pass=/root/agentbox-luks-pass
luks=$(blkid -t TYPE=crypto_LUKS -o device | head -n1)
[ -n "$luks" ] || { echo "no LUKS partition found" >&2; exit 2; }
disk=/dev/$(lsblk -no PKNAME "$luks" | head -n1)
esp=$(lsblk -lnpo NAME,PARTTYPE "$disk" | awk 'tolower($2)=="c12a7328-f81f-11d2-ba4b-00a0c93ec93b"{print $1; exit}')
[ -n "$esp" ] || { echo "no ESP on $disk" >&2; exit 2; }
echo "LUKS $luks, ESP $esp"

cryptsetup open --key-file "$pass" "$luks" agentboxroot
cleanup() {
  umount -R /mnt 2>/dev/null || true
  cryptsetup close agentboxroot 2>/dev/null || true
}
trap cleanup EXIT
mount -o subvol=@ /dev/mapper/agentboxroot /mnt
mount -o subvol=@home /dev/mapper/agentboxroot /mnt/home
mount "$esp" /mnt/boot

# A random keyfile in a fast pbkdf2 slot that cryptsetup tries first: the Argon2id passphrase
# slot would cost about 2 s of every boot.
key=/etc/cryptsetup-keys.d/root.key
install -d -m 0700 /mnt/etc/cryptsetup-keys.d
head -c 64 /dev/urandom > "/mnt$key"
chmod 0400 "/mnt$key"
slot=$(cryptsetup luksDump --dump-json-metadata "$luks" | jq -r '[range(0;32)|tostring] - (.keyslots|keys) | .[0]')
cryptsetup luksAddKey --batch-mode --key-file "$pass" --key-slot "$slot" \\
  --pbkdf pbkdf2 --pbkdf-force-iterations 1000 "$luks" "/mnt$key"
cryptsetup config "$luks" --key-slot "$slot" --priority prefer
echo "keyfile in slot $slot"

# Omarchy boots with the busybox encrypt hook (cryptdevice=), which reads a keyfile only when
# the command line names it: the same two drop-ins Omarchy's deferred provisioning writes.
install -d /mnt/etc/mkinitcpio.conf.d /mnt/etc/limine-entry-tool.d
echo "FILES+=($key)" > /mnt/etc/mkinitcpio.conf.d/90-agentbox-root-key.conf
echo "KERNEL_CMDLINE[default]+=\\" cryptkey=rootfs:$key\\"" > /mnt/etc/limine-entry-tool.d/90-agentbox-root-key.conf
arch-chroot /mnt limine-update
conf=$(find /mnt/boot -name limine.conf | head -n1)
grep -q "cryptkey=rootfs:$key" "$conf" || { echo "limine.conf has no cryptkey= after limine-update" >&2; exit 3; }

# The bake logs in as vscode with the bake key, and runs the install script through sudo.
uid=$(awk -F: '$1=="vscode"{print $3}' /mnt/etc/passwd)
[ -n "$uid" ] || { echo "no vscode user in the installed system" >&2; exit 4; }
install -d -m 0700 /mnt/home/vscode/.ssh
printf '%s\\n' "$pubkey" > /mnt/home/vscode/.ssh/authorized_keys
chmod 0600 /mnt/home/vscode/.ssh/authorized_keys
chown -R "$uid:$uid" /mnt/home/vscode/.ssh
echo 'vscode ALL=(ALL) NOPASSWD: ALL' > /mnt/etc/sudoers.d/90-agentbox-vscode
chmod 0440 /mnt/etc/sudoers.d/90-agentbox-vscode
arch-chroot /mnt systemctl enable sshd.service
# ufw cannot reach netfilter from the chroot but still records the rule for its next start.
arch-chroot /mnt ufw allow ssh >/dev/null 2>&1 || true
grep -q -- '--dport 22 -j ACCEPT' /mnt/etc/ufw/user.rules || { echo "ufw has no rule for ssh" >&2; exit 5; }

sync
cleanup
trap - EXIT
echo AGENTBOX_KEYFILE_OK
`;

/**
 * Omarchy's first run happened during the bake, and its toasts ("Set up your agent", themes,
 * keybindings, Wi-Fi) live in the shell's notification files, which every box would restore.
 * The shell is stopped first so it cannot write them back: its launcher's TERM trap ends the
 * respawn loop, and the bracket keeps `pkill -f` off this ssh command line, which carries the
 * pattern. The done markers keep first run and its once-only invitations from coming back at a
 * box's first login: the agent is agentbox's, and a VM has no Wi-Fi or fingerprint reader.
 */
const OMARCHY_NOTIFICATIONS_RESET = [
  'pkill -TERM -u "$(id -u)" -f "omarchy-launch-shel[l]"',
  'for _ in $(seq 1 40); do pgrep -u "$(id -u)" -x quickshell >/dev/null || break; sleep 0.25; done',
  'pkill -KILL -u "$(id -u)" -x quickshell',
  'rm -f ~/.local/state/omarchy/notifications/live.json ~/.local/state/omarchy/notifications/history.json ~/.local/state/omarchy/notifications/quiet.json',
  'mkdir -p ~/.local/state/omarchy/done',
  'touch ~/.local/state/omarchy/done/first-run-user ~/.local/state/omarchy/done/agent-setup-invitation ~/.local/state/omarchy/done/fingerprint-setup-invitation',
].join('; ');

/** The bake key and machine identity leave the disk; the next boot is a new box's first. */
const GENERALISE = [
  OMARCHY_NOTIFICATIONS_RESET,
  'sudo rm -f /etc/ssh/ssh_host_*',
  'sudo truncate -s 0 /etc/machine-id',
  'sudo rm -f /var/lib/agentbox/seed-instance-id /var/lib/systemd/random-seed',
  'sudo journalctl --rotate >/dev/null 2>&1; sudo journalctl --vacuum-time=1s >/dev/null 2>&1',
  'sudo rm -f /var/log/agentbox/*.log.prev',
  'rm -f ~/.bash_history',
  // Chrome's lock names the bake host; on a box (another hostname) it refuses to start.
  'rm -f ~/.config/google-chrome/Singleton* ~/.config/chromium/Singleton*',
  'sudo fstrim -av >/dev/null 2>&1 || true',
  'sync',
].join('; ');

export async function prepareVzOmarchy(
  opts: PrepareVzOmarchyOptions = {},
): Promise<PrepareVzOmarchyResult> {
  const deps = opts.deps ?? defaultVzDeps();
  const home = deps.home();
  const log = opts.onLog ?? (() => {});
  const progress = (step: string) => log(`prepare-vz-omarchy: ${step}`);
  const writeIso = opts.writeIso ?? writeLabelledIso;
  const started = Date.now();

  if ((opts.agents ?? []).length > 0) {
    throw new UserFacingError(
      'vz-omarchy bakes only the agentless base: the agent installs into each box at create. ' +
        'Run `agentbox prepare --provider vz-omarchy` without --agents.',
    );
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new UserFacingError('the vz-omarchy provider needs macOS on Apple silicon');
  }

  const assets = resolveOmarchyAssets({
    ...(opts.cliRuntimeRoot ? { cliRuntimeRoot: opts.cliRuntimeRoot } : {}),
    ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
  });
  const manifest = await omarchyManifest(assets);
  const fp = manifest.fingerprint;
  const description = opts.name ?? `agentbox-base-vz-omarchy-${fp.slice(0, 12)}`;

  const existing = currentOmarchyBase(readOmarchyPreparedState(home));
  if (!opts.force && existing && existing.contextSha256 === fp) {
    progress(
      `base ${existing.description} already matches (${fp.slice(0, 12)}); skipping the bake ` +
        '(pass --force to rebuild)',
    );
    return { snapshotName: existing.description, dir: existing.dir, baked: false };
  }
  if (existing) {
    progress(
      existing.contextSha256 === fp
        ? 'rebuilding the base (--force)'
        : `build context changed (was ${existing.contextSha256.slice(0, 12)}, now ${fp.slice(0, 12)}); rebuilding the base`,
    );
  }

  progress('building the agentbox-vz helper (cached after the first build)');
  const binary = await deps.helperBinary('vz-omarchy', log);

  progress(`fetching the Omarchy ${OMARCHY_ISO.version} aarch64 ISO`);
  const iso = await ensureOmarchyIso({
    home,
    log: (l) => log(`prepare-vz-omarchy: ${l}`),
    ...(opts.isoFetchImpl ? { fetchImpl: opts.isoFetchImpl } : {}),
  });

  const stamp = `${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  const bakeDir = join(vzBakesDir(home), stamp);
  const resource: BakeResource = { kind: BAKE_DIR_KIND, id: bakeDir };
  await mkdir(vzBakesDir(home), { recursive: true, mode: 0o700 });
  await mkdir(bakeDir, { mode: 0o700 });
  opts.onResource?.({ type: 'created', resource });

  const live: HelperClient[] = [];
  try {
    const disk = join(bakeDir, BASE_DISK);
    await writeFile(disk, '', { mode: 0o600 });
    const fh = await open(disk, 'r+');
    await fh.truncate(VZ_DISK_GB * 1024 ** 3);
    await fh.close();

    const key = await deps.mintKey(join(bakeDir, 'ssh'), `agentbox-vz-omarchy-bake-${stamp}`);
    const hostname = `vzobake-${stamp}`.slice(0, 63);
    const secrets = randomAutoinstallSecrets();
    const cpus = bakeCpus();
    const vm = (disks: VmDisk[], extra: { hostname?: string } = {}) => ({
      version: 1 as const,
      kind: 'linux' as const,
      cpus,
      memoryMiB: BAKE_MEMORY_GB * 1024,
      disks,
      console: true,
      display: OMARCHY_DISPLAY,
      ...extra,
    });
    const dirs = Object.fromEntries(PHASE_DIRS.map((p) => [p, join(bakeDir, p)])) as Record<
      (typeof PHASE_DIRS)[number],
      string
    >;
    for (const d of Object.values(dirs)) await mkdir(d, { mode: 0o700 });

    // 1. install
    let t = Date.now();
    await writeIso(
      join(dirs.install, 'cidata.iso'),
      'cidata',
      cidataFiles({
        diskBytes: VZ_DISK_GB * 1024 ** 3,
        hostname,
        username: USER,
        userPasswordHash: secrets.userPasswordHash,
        luksPassphrase: secrets.luksPassphrase,
        authorizedKey: key.publicKey,
      }),
    );
    await writeVmConfig(
      dirs.install,
      vm([
        { path: disk },
        { path: 'cidata.iso', readOnly: true },
        { path: iso.path, readOnly: true, bus: 'usb' },
      ]),
    );
    progress(`booting the installer (${String(cpus)} vCPU / ${String(BAKE_MEMORY_GB)} GB)`);
    const installer = await deps.spawnHelper({ binary, boxDir: dirs.install, cold: true });
    live.push(installer);
    const liveA = await liveRootSsh(
      dirs.install,
      installer,
      key.publicKey,
      join(dirs.install, 'known_hosts'),
      key.privatePath,
      deps,
    );
    progress(`live ISO up at ${liveA.host} after ${secs(t)}; Omarchy's autoinstall is running`);
    const tail = deps.ssh
      .exec(liveA, `bash -c ${shellQuote(TAIL_INSTALL_SCRIPT)}`, {
        timeoutMs: INSTALL_TIMEOUT_MS,
        onLine: (l) => log(`[omarchy] ${l}`),
      })
      .catch(() => undefined);
    const waited = await deps.ssh.exec(liveA, `bash -c ${shellQuote(WAIT_INSTALL_SCRIPT)}`, {
      timeoutMs: INSTALL_TIMEOUT_MS,
    });
    await tail;
    const status = /status=(\d+)/.exec(waited.stdout)?.[1];
    if (status === undefined && waited.exitCode !== 255) {
      throw new Error(`vz-omarchy: could not follow the install (exit ${String(waited.exitCode)})`);
    }
    if (status !== undefined && status !== '0') {
      const logTail = await deps.ssh
        .exec(liveA, 'tail -n 40 /var/log/omarchy-install.log', { timeoutMs: 15_000 })
        .then((r) => r.stdout)
        .catch(() => '');
      throw new Error(`vz-omarchy: the Omarchy install failed (status ${status})\n${logTail}`);
    }
    // A dropped session (255) after the installer exited is its own reboot, which comes only
    // once the target is released.
    if (/released=no/.test(waited.stdout)) {
      throw new Error('vz-omarchy: the installer did not release the target disk');
    }
    await installer.stop({ force: true });
    progress(`installed in ${secs(t)}`);

    // 2. keyfile
    t = Date.now();
    await writeVmConfig(dirs.live, vm([{ path: iso.path, readOnly: true }, { path: disk }]));
    progress('booting the live ISO again to add the LUKS keyfile');
    const liveVm = await deps.spawnHelper({ binary, boxDir: dirs.live, cold: true });
    live.push(liveVm);
    const liveB = await liveRootSsh(
      dirs.live,
      liveVm,
      key.publicKey,
      join(dirs.live, 'known_hosts'),
      key.privatePath,
      deps,
    );
    const passFile = join(dirs.live, 'luks-pass');
    const scriptFile = join(dirs.live, 'keyfile.sh');
    await writeFile(passFile, secrets.luksPassphrase, { mode: 0o600 });
    await writeFile(scriptFile, KEYFILE_SCRIPT, { mode: 0o700 });
    await deps.ssh.upload(liveB, passFile, '/root/agentbox-luks-pass');
    await deps.ssh.upload(liveB, scriptFile, '/root/agentbox-keyfile.sh');
    await rm(passFile, { force: true });
    const keyed = await deps.ssh.exec(
      liveB,
      `chmod 600 /root/agentbox-luks-pass && bash /root/agentbox-keyfile.sh ${shellQuote(key.publicKey.trim())}`,
      { timeoutMs: 10 * 60_000, onLine: (l) => log(`[keyfile] ${l}`) },
    );
    if (keyed.exitCode !== 0 || !keyed.stdout.includes('AGENTBOX_KEYFILE_OK')) {
      throw new Error(
        `vz-omarchy: the LUKS keyfile step failed (exit ${String(keyed.exitCode)})\n${keyed.stderr.slice(-800)}`,
      );
    }
    await liveVm.stop({
      guestShutdown: () => deps.ssh.exec(liveB, 'systemctl poweroff', { timeoutMs: 15_000 }),
      guestShutdownTimeoutMs: 30_000,
    });
    progress(`keyfile added in ${secs(t)}`);

    // 3. boot the installed disk with nobody at the keyboard, then install the box tooling
    t = Date.now();
    await writeVmConfig(dirs.boot, vm([{ path: disk }], { hostname }));
    progress('booting the installed system (unattended LUKS unlock)');
    const boot = await deps.spawnHelper({ binary, boxDir: dirs.boot, cold: true });
    live.push(boot);
    const ipRes = await boot.ip(BOOT_IP_MS);
    if (!ipRes.ip) {
      throw new Error(
        `vz-omarchy: the installed system got no address within ${String(BOOT_IP_MS / 1000)} s ` +
          '(stuck at the LUKS prompt?)\n' +
          (await readHelperLogTail(dirs.boot, 15)),
      );
    }
    const target: SshTargetArgs = {
      host: ipRes.ip,
      user: USER,
      identity: key.privatePath,
      knownHosts: join(dirs.boot, 'known_hosts'),
    };
    if (!(await deps.ssh.waitReady(target, BOOT_SSH_MS))) {
      throw new Error(`vz-omarchy: ssh on the installed system (${ipRes.ip}) did not come up`);
    }
    progress(`installed system answered ssh at ${ipRes.ip} after ${secs(t)}`);

    t = Date.now();
    progress(`copying ${String(assets.length)} runtime assets`);
    await uploadAssets(deps, target, assets);
    progress('running install-box-arch.sh');
    const install = await deps.ssh.exec(
      target,
      'sudo mkdir -p /var/log/agentbox && set -o pipefail && sudo bash -x /tmp/agentbox-install.sh 2>&1 | sudo tee /var/log/agentbox/install.log',
      { timeoutMs: SCRIPT_TIMEOUT_MS, onLine: (l) => log(`[install] ${l}`) },
    );
    if (install.exitCode !== 0) {
      throw new Error(
        `vz-omarchy: install-box-arch.sh failed (exit ${String(install.exitCode)}); the trace ` +
          `is in ${bakeDir} until the next bake cleanup.\n${install.stderr.slice(-500)}`,
      );
    }
    progress(`install script complete in ${secs(t)}`);

    const desktop = await deps.ssh.exec(
      target,
      'for _ in $(seq 1 60); do pgrep -x Hyprland >/dev/null && exit 0; sleep 1; done; exit 1',
      { timeoutMs: 90_000 },
    );
    if (desktop.exitCode !== 0) {
      throw new Error('vz-omarchy: Hyprland is not running in the installed system');
    }

    progress('generalising the guest and powering off');
    const gen = await deps.ssh.exec(target, GENERALISE, { timeoutMs: 180_000 });
    if (gen.exitCode !== 0) {
      throw new Error(`vz-omarchy: generalising failed (exit ${String(gen.exitCode)})`);
    }
    const stopped = await boot.stop({
      guestShutdown: () =>
        deps.ssh.exec(target, 'rm -f ~/.ssh/authorized_keys; sync; sudo systemctl poweroff', {
          timeoutMs: 15_000,
        }),
      guestShutdownTimeoutMs: 90_000,
    });
    if (stopped.how === 'force') {
      throw new Error('vz-omarchy: the guest did not shut down cleanly; refusing to keep its disk');
    }

    const baseDir = vzBaseDir(OMARCHY_PROVIDER, fp.slice(0, 16), home);
    const aside = existsSync(baseDir) ? `${baseDir}.old-${stamp}` : null;
    await mkdir(resolve(baseDir, '..'), { recursive: true, mode: 0o700 });
    if (aside) await rename(baseDir, aside);
    await mkdir(baseDir, { mode: 0o700 });
    await rename(disk, join(baseDir, BASE_DISK));
    const diskBytes = (await stat(join(baseDir, BASE_DISK))).size;

    const cli = readCliStamp();
    const base: PreparedOmarchyBase = {
      ...(opts.machineId !== undefined ? bakedByStamp(opts.machineId) : bakedByStamp()),
      description,
      dir: baseDir,
      contextSha256: fp,
      files: manifest.files,
      createdAt: new Date().toISOString(),
      omarchyVersion: OMARCHY_ISO.version,
      isoSha256: iso.sha256,
      diskBytes,
      cliVersion: cli.cliVersion,
      cliCommit: cli.cliCommit,
    };
    writeOmarchyPreparedState({ schema: 1, base }, home);
    progress(`wrote ${omarchyPreparedStatePath(home)}`);

    if (aside) await rm(aside, { recursive: true, force: true });
    if (existing && resolve(existing.dir) !== resolve(baseDir) && isUnder(existing.dir, home)) {
      await rm(existing.dir, { recursive: true, force: true });
      progress(`removed the superseded base ${existing.description}`);
    }

    await rm(bakeDir, { recursive: true, force: true });
    opts.onResource?.({ type: 'released', resource });
    progress(`base ${description} ready in ${secs(started)} (${baseDir})`);
    return { snapshotName: description, dir: baseDir, baked: true };
  } catch (err) {
    progress('bake failed; removing the bake VMs');
    const res = await cleanupVzOmarchyBakeResources([resource], { deps, onLog: log });
    if (res.deleted.length > 0) opts.onResource?.({ type: 'released', resource });
    throw err;
  }
}

async function uploadAssets(deps: VzDeps, target: SshTargetArgs, assets: ResolvedAsset[]) {
  // One at a time, as on hetzner: a burst of fresh connections trips sshd's MaxStartups.
  for (const asset of assets) {
    const remote = `/tmp/${asset.remoteBasename}`;
    await deps.ssh.upload(target, asset.localPath, remote);
    if (asset.remoteMode !== undefined) {
      await deps.ssh.exec(target, `chmod ${asset.remoteMode.toString(8)} ${shellQuote(remote)}`);
    }
  }
}

function isUnder(dir: string, home: string): boolean {
  return resolve(dir).startsWith(`${resolve(vzHome(home))}/`);
}

export const prepareVzOmarchyProvider: NonNullable<Provider['prepare']> = async (req) => {
  const r = await prepareVzOmarchy({
    ...(req.name ? { name: req.name } : {}),
    ...(req.force ? { force: req.force } : {}),
    ...(req.agents ? { agents: req.agents } : {}),
    ...(req.onLog ? { onLog: req.onLog } : {}),
    ...(req.onResource ? { onResource: req.onResource } : {}),
  });
  return { snapshotName: r.snapshotName };
};

/**
 * Remove what an interrupted bake left: stop the helper of each of its boots and delete the bake
 * dir. Only dirs under `~/.agentbox/vz/bakes/` are touched.
 */
export async function cleanupVzOmarchyBakeResources(
  resources: BakeResource[],
  opts: { onLog?: (line: string) => void; deps?: VzDeps } = {},
): Promise<BakeCleanupResult> {
  const deps = opts.deps ?? defaultVzDeps();
  const log = opts.onLog ?? (() => {});
  const bakes = resolve(vzBakesDir(deps.home()));
  const result: BakeCleanupResult = { deleted: [], failed: [] };
  for (const r of resources) {
    try {
      if (r.kind !== BAKE_DIR_KIND) throw new Error(`unknown vz bake resource kind '${r.kind}'`);
      const dir = resolve(r.id);
      if (!dir.startsWith(`${bakes}/`)) throw new Error(`${r.id} is not a vz bake dir`);
      for (const d of [dir, ...PHASE_DIRS.map((p) => join(dir, p))]) {
        const p = await deps.probeHelper(d);
        if (p.status === 'running') {
          await p.client.stop({ force: true }).catch((e: unknown) => {
            if (!(e instanceof HelperError)) throw e;
          });
        } else if (p.status === 'unresponsive') {
          try {
            process.kill(p.pid, 'SIGKILL');
          } catch {
            // already gone
          }
        }
      }
      await rm(dir, { recursive: true, force: true });
      log(`prepare-vz-omarchy: removed bake ${dir}`);
      result.deleted.push(r);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log(`prepare-vz-omarchy: could not remove bake ${r.id}: ${error}`);
      result.failed.push({ resource: r, error });
    }
  }
  return result;
}

/** `preparedBaseExists` for the provider module: the base exists while its disk does. */
export function vzOmarchyPreparedBaseExists(record: unknown): Promise<boolean | undefined> {
  const dir = (record as { base?: { dir?: unknown } } | null)?.base?.dir;
  if (typeof dir !== 'string') return Promise.resolve(undefined);
  return Promise.resolve(existsSync(join(dir, BASE_DISK)));
}
