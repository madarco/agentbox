/**
 * `agentbox prepare --provider vz-macos`: bake the macOS base every vz-macos box clones (plan §6.2).
 *
 * 1. The newest IPSW this Mac can install, from Apple's catalog, downloaded (resumably) into
 *    `~/.agentbox/vz/ipsw/` and shared by later bakes of the same build.
 * 2. `VZMacOSInstaller` into a builder dir (about 200 s).
 * 3. A provisioned first boot (the macOS 27 API): user `vscode` with a random password,
 *    auto-login and Remote Login. Over that password session the host installs its builder key
 *    and passwordless sudo, then runs the darwin install script (scripts/macos/install-macos.sh)
 *    as root.
 * 4. A shutdown, the Screen Sharing agent's Screen Recording and input grant written into the
 *    stopped disk's system TCC.db (macos-tcc.ts), and a cold boot, after which the bake checks
 *    the paths, Screen Sharing and its grant, and that no Setup Assistant came back.
 * 5. Generalise (builder key, SSH host keys and seed state removed), shut down over SSH, and keep
 *    `disk.raw`, `aux.img` and `hardware-model` as the base. `machine-id` and `mac` stay behind:
 *    each box gets its own.
 *
 * Apple's licence allows macOS VMs on the user's own Mac only, so this base is never shared or
 * downloaded from anywhere (plan §10, Phase 9).
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { cpus as hostCpus } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { execa } from 'execa';
import type { Provider } from '@agentbox/core';
import type { BakeResource, BakeResourceEvent } from '@agentbox/core';
import { UserFacingError } from '@agentbox/core';
import { bakedByStamp, readCliStamp, type SshTargetArgs } from '@agentbox/sandbox-core';
import { readHelperLogTail, type HelperClient } from './helper-client.js';
import { macosContextManifest, resolveMacosAssets } from './macos-assets.js';
import {
  currentMacosBase,
  MACOS_BASE_FILES,
  macosPreparedStatePath,
  readMacosPreparedState,
  writeMacosPreparedState,
  type PreparedVzMacosBase,
} from './macos-prepared-state.js';
import { withMacosSlot } from './macos-slots.js';
import {
  grantScreenSharingOnDisk,
  missingScreenSharingGrants,
  SCREEN_SHARING_CHECK_SQL,
  SYSTEM_TCC_DB,
} from './macos-tcc.js';
import {
  assertMacOSGuestHost,
  downloadIpsw,
  hostMacOSVersion,
  installMacOS,
  ipswDir,
  latestSupportedIpsw,
} from './macos.js';
import { vzBakesDir, vzBaseDir, vzHome } from './paths.js';
import { cleanupVzBakeResources } from './prepare.js';
import { defaultVzDeps, type VzDeps } from './transport.js';
import { writeVmConfig } from './vm-config.js';

const BOX_USER = 'vscode';
const BAKE_MEMORY_GB = 8;
const BAKE_DISK_GIB = 64;
const IP_WAIT_MS = 180_000;
const SSH_WAIT_MS = 5 * 60_000;
const INSTALL_TIMEOUT_MS = 45 * 60_000;
const STAGE = '/tmp/agentbox-macos';
const BAKE_DIR_KIND = 'vm';

/** A password-only SSH command, for the provisioned guest before any key is installed. */
export type PasswordSshExec = (args: {
  host: string;
  user: string;
  /** A 0600 file holding the password. */
  passwordFile: string;
  knownHosts: string;
  cmd: string;
  /** Written to the remote command's stdin. */
  input?: string;
  timeoutMs: number;
}) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

/** OpenSSH with `SSH_ASKPASS` reading the password file: no key, no terminal. */
export const opensshPasswordExec: PasswordSshExec = async (a) => {
  const askpass = `${a.passwordFile}.askpass`;
  await writeFile(askpass, `#!/bin/sh\ncat '${a.passwordFile.replace(/'/g, `'\\''`)}'\n`, {
    mode: 0o700,
  });
  const r = await execa(
    'ssh',
    [
      '-o',
      'PreferredAuthentications=password,keyboard-interactive',
      '-o',
      'PubkeyAuthentication=no',
      '-o',
      'NumberOfPasswordPrompts=1',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      `UserKnownHostsFile=${a.knownHosts}`,
      '-o',
      'ConnectTimeout=5',
      '-o',
      'LogLevel=ERROR',
      `${a.user}@${a.host}`,
      a.cmd,
    ],
    {
      env: { SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0' },
      ...(a.input !== undefined ? { input: a.input } : { stdin: 'ignore' }),
      timeout: a.timeoutMs,
      reject: false,
    },
  );
  return {
    exitCode: typeof r.exitCode === 'number' ? r.exitCode : 255,
    stdout: String(r.stdout ?? ''),
    stderr: String(r.stderr ?? ''),
  };
};

export interface PrepareVzMacosOptions {
  name?: string;
  force?: boolean;
  agents?: string[];
  /** A local IPSW to install instead of the catalog's newest (skips the download). */
  ipsw?: string;
  onLog?: (line: string) => void;
  onResource?: (event: BakeResourceEvent) => void;
  deps?: VzDeps;
  passwordSsh?: PasswordSshExec;
  /** The guest's time zone. Default: this Mac's. */
  timeZone?: string;
  machineId?: string | null;
  cliRuntimeRoot?: string;
  /** Writes the Screen Sharing TCC grant into the stopped builder's disk. Tests replace it. */
  grantScreenSharing?: (disk: string, workDir: string) => Promise<void>;
}

export interface PrepareVzMacosResult {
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

/** Refuse a host that cannot run macOS guests, before any download. */
export async function assertVzMacosHost(): Promise<void> {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new UserFacingError('the vz-macos provider needs macOS on Apple silicon');
  }
  try {
    assertMacOSGuestHost(await hostMacOSVersion());
  } catch (err) {
    throw new UserFacingError(err instanceof Error ? err.message : String(err));
  }
}

export async function prepareVzMacos(
  opts: PrepareVzMacosOptions = {},
): Promise<PrepareVzMacosResult> {
  const deps = opts.deps ?? defaultVzDeps();
  const passwordSsh = opts.passwordSsh ?? opensshPasswordExec;
  const home = deps.home();
  const log = opts.onLog ?? (() => {});
  const progress = (step: string) => log(`prepare-vz-macos: ${step}`);
  const started = Date.now();

  if ((opts.agents ?? []).length > 0) {
    throw new UserFacingError(
      'vz-macos bakes only the agentless base: the agent installs into each box at create. ' +
        'Run `agentbox prepare --provider vz-macos` without --agents.',
    );
  }
  await assertVzMacosHost();

  const assets = resolveMacosAssets(
    opts.cliRuntimeRoot ? { cliRuntimeRoot: opts.cliRuntimeRoot } : {},
  );
  const manifest = await macosContextManifest(assets);
  const fp = manifest.contextSha256;
  const description = opts.name ?? `agentbox-base-vz-macos-${fp.slice(0, 12)}`;

  const existing = currentMacosBase(readMacosPreparedState(home));
  if (!opts.force && existing && existing.contextSha256 === fp) {
    progress(
      `base ${existing.description} already matches the build context (${fp.slice(0, 12)}); ` +
        'skipping the bake (pass --force to rebuild, for example on a new macOS release)',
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
  const binary = await deps.helperBinary('vz-macos', log);

  let ipswPath: string;
  let macosBuild: string | undefined;
  let macosVersion: string | undefined;
  if (opts.ipsw) {
    if (!existsSync(opts.ipsw)) throw new UserFacingError(`vz-macos: no IPSW at ${opts.ipsw}`);
    ipswPath = resolve(opts.ipsw);
    progress(`installing from ${ipswPath}`);
  } else {
    progress("asking Apple's catalog for the newest macOS this Mac can run");
    const info = await latestSupportedIpsw(binary);
    if (!info.supported) {
      throw new UserFacingError(
        `vz-macos: macOS ${info.osVersion} (${info.build}) from Apple's catalog cannot run on this Mac`,
      );
    }
    macosBuild = info.build;
    macosVersion = info.osVersion;
    ipswPath = join(ipswDir(home), basename(new URL(info.url).pathname));
    progress(`macOS ${info.osVersion} (${info.build}): ${ipswPath}`);
    let lastPct = -1;
    const dl = await downloadIpsw({
      url: info.url,
      dest: ipswPath,
      onProgress: ({ bytes, total }) => {
        if (!total) return;
        const pct = Math.floor((bytes / total) * 20) * 5;
        if (pct > lastPct) {
          lastPct = pct;
          progress(`download ${String(pct)}% of ${(total / 1e9).toFixed(1)} GB`);
        }
      },
    });
    progress(
      dl.ms === 0
        ? `using the downloaded IPSW (${(dl.bytes / 1e9).toFixed(1)} GB)`
        : `downloaded ${(dl.bytes / 1e9).toFixed(1)} GB in ${String(Math.round(dl.ms / 1000))} s`,
    );
  }

  const stamp = `${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  const bakeDir = join(vzBakesDir(home), stamp);
  const resource: BakeResource = { kind: BAKE_DIR_KIND, id: bakeDir };
  await mkdir(vzBakesDir(home), { recursive: true, mode: 0o700 });
  await mkdir(bakeDir, { mode: 0o700 });
  opts.onResource?.({ type: 'created', resource });

  try {
    const passwordFile = join(bakeDir, 'password');
    await writeFile(passwordFile, `${randomBytes(15).toString('base64url')}\n`, { mode: 0o600 });
    const cpus = bakeCpus();
    await writeVmConfig(bakeDir, {
      version: 1,
      kind: 'macos',
      cpus,
      memoryMiB: BAKE_MEMORY_GB * 1024,
      disks: [{ path: 'disk.raw' }],
      provision: { username: BOX_USER, passwordFile: 'password' },
    });

    // The installer runs a macOS VM too, so the slot is held from the install to the first boot.
    let client: HelperClient = await withMacosSlot(home, deps.probeHelper, bakeDir, async () => {
      progress(`installing macOS into the builder (about 3-4 min)`);
      let lastPct = -1;
      const done = await installMacOS({
        binary,
        ipsw: ipswPath,
        boxDir: bakeDir,
        diskGiB: BAKE_DISK_GIB,
        onEvent: (e) => {
          if (e.event === 'image') {
            macosBuild ??= e.build;
            macosVersion ??= e.osVersion;
          }
          if (e.event === 'progress' && Math.floor(e.percent / 10) > lastPct) {
            lastPct = Math.floor(e.percent / 10);
            progress(`install ${String(Math.round(e.percent))}%`);
          }
        },
      });
      progress(
        `installed macOS ${done.osVersion} (${done.build}) in ${String(Math.round(done.ms / 1000))} s, ${done.diskGiB.toFixed(1)} GiB`,
      );
      progress(
        `first boot with guest provisioning (${String(cpus)} vCPU / ${String(BAKE_MEMORY_GB)} GB)`,
      );
      return retryAuxLock(() =>
        deps.spawnHelper({ binary, boxDir: bakeDir, cold: true, readyTimeoutMs: 120_000 }),
      );
    });

    const ipRes = await client.ip(IP_WAIT_MS);
    if (!ipRes.ip) {
      throw new Error(
        `vz-macos: the builder got no address within ${String(IP_WAIT_MS / 1000)} s\n` +
          (await readHelperLogTail(bakeDir, 15)),
      );
    }
    const ip = ipRes.ip;
    const knownHosts = join(bakeDir, 'ssh', 'known_hosts');
    await mkdir(join(bakeDir, 'ssh'), { recursive: true, mode: 0o700 });

    progress(`waiting for the provisioned user's ssh on ${ip}`);
    const pw = (cmd: string, input?: string, timeoutMs = 60_000) =>
      passwordSsh({
        host: ip,
        user: BOX_USER,
        passwordFile,
        knownHosts,
        cmd,
        timeoutMs,
        ...(input !== undefined ? { input } : {}),
      });
    const deadline = Date.now() + SSH_WAIT_MS;
    for (;;) {
      const r = await pw('true', undefined, 20_000);
      if (r.exitCode === 0) break;
      if (Date.now() >= deadline) {
        throw new Error(
          `vz-macos: the provisioned guest never accepted ssh with its password (${r.stderr.trim().slice(-300)})`,
        );
      }
      await new Promise((res) => setTimeout(res, 2_000));
    }
    progress(`ssh up ${String(Math.round((Date.now() - started) / 1000))} s into the bake`);

    const key = await deps.mintKey(join(bakeDir, 'ssh'), `agentbox-vz-macos-bake-${stamp}`);
    const sudoers = `${BOX_USER} ALL=(ALL) NOPASSWD: ALL`;
    const setup = await pw(
      [
        'set -e',
        'umask 077',
        'mkdir -p ~/.ssh',
        `printf '%s\\n' ${shellQuote(key.publicKey)} >> ~/.ssh/authorized_keys`,
        // The password comes on stdin, never on a command line.
        `sudo -S -p '' sh -c ${shellQuote(`printf '%s\\n' ${shellQuote(sudoers)} > /etc/sudoers.d/agentbox && chmod 0440 /etc/sudoers.d/agentbox && visudo -cf /etc/sudoers.d/agentbox`)}`,
      ].join(' && '),
      (await readPasswordLine(passwordFile)) + '\n',
    );
    if (setup.exitCode !== 0) {
      throw new Error(
        `vz-macos: installing the builder key and sudo failed (exit ${String(setup.exitCode)}): ${(setup.stderr || setup.stdout).trim().slice(-400)}`,
      );
    }

    let target: SshTargetArgs = {
      host: ip,
      user: BOX_USER,
      identity: key.privatePath,
      knownHosts,
    };
    if (!(await deps.ssh.waitReady(target, 60_000))) {
      throw new Error(`vz-macos: the builder key was installed but ssh with it fails on ${ip}`);
    }
    const nopw = await deps.ssh.exec(target, 'sudo -n true', { timeoutMs: 30_000 });
    if (nopw.exitCode !== 0) throw new Error('vz-macos: passwordless sudo did not take');

    progress(`copying ${String(assets.length)} bake files`);
    await deps.ssh.exec(target, `rm -rf ${STAGE} && mkdir -p ${STAGE} && chmod 700 ${STAGE}`);
    for (const a of assets) {
      const remote = `${STAGE}/${a.name}`;
      await deps.ssh.upload(target, a.localPath, remote);
      await deps.ssh.exec(target, `chmod ${a.mode.toString(8)} ${shellQuote(remote)}`);
    }
    await deps.ssh.upload(target, passwordFile, `${STAGE}/password`);
    await deps.ssh.exec(target, `chmod 600 ${STAGE}/password`);

    const tz = opts.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    progress(
      'running install-macos.sh in the builder (Command Line Tools, Node, tmux, ctl, shims, Screen Sharing; about 6-9 min)',
    );
    const install = await deps.ssh.exec(
      target,
      'sudo mkdir -p /var/log/agentbox && set -o pipefail && ' +
        `sudo env AGENTBOX_BOX_USER=${BOX_USER} AGENTBOX_TZ=${shellQuote(tz)} bash -x ${STAGE}/install-macos.sh 2>&1 | sudo tee /var/log/agentbox/install-macos.log`,
      { timeoutMs: INSTALL_TIMEOUT_MS, onLine: (line) => log(`[install] ${line}`) },
    );
    if (install.exitCode !== 0) {
      throw new Error(
        install.exitCode === 72
          ? 'vz-macos: the Command Line Tools could not be installed in the builder (softwareupdate ' +
              'offered none or failed). Check the network and re-run `agentbox prepare --provider vz-macos --force`.'
          : `vz-macos: install-macos.sh failed in the builder (exit ${String(install.exitCode)}).\n${install.stderr.slice(-500)}`,
      );
    }

    // The Screen Sharing grant can only be written with the guest off (macos-tcc.ts), so the
    // check boot that follows the install is a shutdown, the grant, and a cold boot.
    progress('shutting the builder down to grant Screen Sharing its Screen Recording and input');
    const off = await client.stop({
      guestShutdown: () =>
        deps.ssh.exec(target, 'sudo sync; sudo shutdown -h now', { timeoutMs: 30_000 }),
      guestShutdownTimeoutMs: 120_000,
    });
    if (off.how === 'force') {
      throw new Error('vz-macos: the builder did not shut down cleanly after the install');
    }
    await (opts.grantScreenSharing ?? grantScreenSharingOnDisk)(join(bakeDir, 'disk.raw'), bakeDir);
    progress('granted; booting the builder again to check what a box boots into');
    client = await withMacosSlot(home, deps.probeHelper, bakeDir, () =>
      retryAuxLock(() =>
        deps.spawnHelper({ binary, boxDir: bakeDir, cold: true, readyTimeoutMs: 120_000 }),
      ),
    );
    const again = await client.ip(IP_WAIT_MS);
    if (!again.ip) {
      throw new Error(
        `vz-macos: the builder got no address after the grant\n${await readHelperLogTail(bakeDir, 15)}`,
      );
    }
    if (again.ip !== target.host) target = { ...target, host: again.ip };
    if (!(await deps.ssh.waitReady(target, SSH_WAIT_MS))) {
      throw new Error(`vz-macos: the builder did not come back on ssh after the grant`);
    }
    // Give the auto-login session a moment: Setup Assistant, if it comes back, starts with it.
    await new Promise((res) => setTimeout(res, 10_000));
    const check = await deps.ssh.exec(
      target,
      [
        `for p in /workspace /home/${BOX_USER} /run; do [ -d "$p" ] || echo "missing:$p"; done`,
        'pgrep -x "Setup Assistant" >/dev/null && echo "setup-assistant"',
        'nc -z 127.0.0.1 5900 >/dev/null 2>&1 || echo "no-screen-sharing"',
        '[ "$(defaults read /Library/Preferences/com.apple.RemoteManagement VNCAlwaysStartOnConsole 2>/dev/null)" = 1 ] || echo "vnc-not-on-console"',
        '[ -x /usr/local/bin/agentbox-ctl ] || echo "no-ctl"',
        '/usr/local/bin/tmux -V >/dev/null 2>&1 || echo "no-tmux"',
        '[ "$(command -v git)" = /usr/local/bin/git ] || echo "no-git-shim"',
        // sshd has Full Disk Access in the guest, so root can read (not write) the system TCC.db.
        `echo "tcc:$(sudo -n sqlite3 '/${SYSTEM_TCC_DB}' ${shellQuote(SCREEN_SHARING_CHECK_SQL)} | tr '\\n' ',')"`,
        'true',
      ].join('; '),
      { timeoutMs: 30_000 },
    );
    const words = check.stdout.split(/\s+/).filter(Boolean);
    const tcc = (words.find((w) => w.startsWith('tcc:')) ?? 'tcc:').slice(4).replace(/,/g, '\n');
    const problems = words.filter((w) => !w.startsWith('tcc:'));
    const ungranted = missingScreenSharingGrants(tcc);
    if (ungranted.length > 0) problems.push(`no-screen-sharing-grant(${ungranted.join(',')})`);
    if (problems.includes('setup-assistant')) {
      throw new Error(
        'vz-macos: Setup Assistant came back after the reboot; this macOS build does not keep the ' +
          'provisioned state. Try a newer IPSW.',
      );
    }
    if (problems.length > 0) {
      throw new Error(`vz-macos: the rebooted builder is not ready: ${problems.join(', ')}`);
    }
    progress(
      'the rebooted builder has /workspace, /home and /run, Screen Sharing with Screen Recording ' +
        'and input, ctl, tmux and the git shim',
    );

    // The base holds no login: the builder key and the SSH host keys go (sshd makes new ones in
    // each box), and so does the seed state, so the first boot of a box applies its own seed.
    progress('generalising and shutting the builder down');
    const generalise = [
      `sudo rm -f /Users/${BOX_USER}/.ssh/authorized_keys /etc/ssh/ssh_host_*`,
      'sudo rm -rf /var/db/agentbox',
      'sudo rm -f /var/log/agentbox-seed.log',
      `rm -f /Users/${BOX_USER}/.zsh_history /Users/${BOX_USER}/.bash_history`,
      'sudo sync',
      'sudo shutdown -h now',
    ].join('; ');
    const stopped = await client.stop({
      guestShutdown: () => deps.ssh.exec(target, generalise, { timeoutMs: 30_000 }),
      guestShutdownTimeoutMs: 120_000,
    });
    if (stopped.how === 'force') {
      throw new Error('vz-macos: the builder did not shut down cleanly; refusing to keep its disk');
    }

    const baseDir = vzBaseDir('vz-macos', fp.slice(0, 16), home);
    const aside = existsSync(baseDir) ? `${baseDir}.old-${stamp}` : null;
    await mkdir(resolve(baseDir, '..'), { recursive: true, mode: 0o700 });
    if (aside) await rename(baseDir, aside);
    await mkdir(baseDir, { mode: 0o700 });
    for (const f of MACOS_BASE_FILES) await rename(join(bakeDir, f), join(baseDir, f));
    // The box user's GUI password (auto-login, the screen lock is off). Clones share it.
    await rename(passwordFile, join(baseDir, 'guest-password'));
    await chmod(join(baseDir, 'guest-password'), 0o600);
    const diskBytes = (await stat(join(baseDir, 'disk.raw'))).blocks * 512;

    const cli = readCliStamp();
    const base: PreparedVzMacosBase = {
      ...(opts.machineId !== undefined ? bakedByStamp(opts.machineId) : bakedByStamp()),
      description,
      dir: baseDir,
      contextSha256: fp,
      files: manifest.files,
      createdAt: new Date().toISOString(),
      ...(macosBuild ? { macosBuild } : {}),
      ...(macosVersion ? { macosVersion } : {}),
      diskBytes,
      cliVersion: cli.cliVersion,
      cliCommit: cli.cliCommit,
    };
    writeMacosPreparedState({ schema: 1, base }, home);
    progress(`wrote ${macosPreparedStatePath(home)}`);

    if (aside) await rm(aside, { recursive: true, force: true });
    if (
      existing &&
      resolve(existing.dir) !== resolve(baseDir) &&
      isUnderVzHome(existing.dir, home)
    ) {
      await rm(existing.dir, { recursive: true, force: true });
      progress(`removed the superseded base ${existing.description}`);
    }

    await rm(bakeDir, { recursive: true, force: true });
    opts.onResource?.({ type: 'released', resource });
    progress(
      `base ${description} ready in ${String(Math.round((Date.now() - started) / 1000))} s (${baseDir}, ${(diskBytes / 1e9).toFixed(1)} GB on disk)`,
    );
    return { snapshotName: description, dir: baseDir, baked: true };
  } catch (err) {
    progress('bake failed; removing the builder VM');
    const res = await cleanupVzBakeResources([resource], { deps, onLog: log });
    if (res.deleted.length > 0) opts.onResource?.({ type: 'released', resource });
    throw err;
  }
}

async function readPasswordLine(file: string): Promise<string> {
  return (await readFile(file, 'utf8')).trim();
}

function isUnderVzHome(dir: string, home: string): boolean {
  return resolve(dir).startsWith(`${resolve(vzHome(home))}/`);
}

export const prepareVzMacosProvider: NonNullable<Provider['prepare']> = async (req) => {
  const r = await prepareVzMacos({
    ...(req.name ? { name: req.name } : {}),
    ...(req.force ? { force: req.force } : {}),
    ...(req.agents ? { agents: req.agents } : {}),
    ...(req.onLog ? { onLog: req.onLog } : {}),
    ...(req.onResource ? { onResource: req.onResource } : {}),
  });
  return { snapshotName: r.snapshotName };
};

/**
 * The installer's VM runs in Virtualization.framework's XPC service, which can hold `aux.img`
 * for a few seconds after the installer exits: the first boot then fails with "Failed to lock
 * auxiliary storage" (measured on two re-bakes in a row). Retry that one error for up to 60 s.
 */
export async function retryAuxLock<T>(
  start: () => Promise<T>,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 12;
  for (let i = 1; ; i++) {
    try {
      return await start();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (i >= attempts || !/Failed to lock auxiliary storage/i.test(msg)) throw err;
      await new Promise((r) => setTimeout(r, opts.delayMs ?? 5_000));
    }
  }
}
