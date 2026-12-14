/**
 * The host-side pieces the vz backend and bake drive, behind one interface so the contract
 * tests can run them without a VM, `cp -c`, `hdiutil` or `ssh`. `defaultVzDeps()` is the
 * production wiring: the agentbox-vz helper, OpenSSH (one ControlMaster per box, shared with
 * hetzner and remote-docker through `SshTunnelManager`), and APFS clones.
 */
import { homedir } from 'node:os';
import { execa } from 'execa';
import {
  SshTunnelManager,
  mintSshKey,
  scpDownload,
  scpUpload,
  sshExec,
  sshOptArgs,
  waitForSsh,
  type MintedSshKey,
  type SshExecOptions,
  type SshExecResult,
  type SshTargetArgs,
} from '@agentbox/sandbox-core';
import { ensureHelperBinary } from './helper-build.js';
import type { HelperFlavor } from './paths.js';
import {
  probeHelper,
  spawnHelper,
  type HelperProbe,
  type HelperClient,
  type SpawnHelperOptions,
} from './helper-client.js';
import { writeSeedIso, type SeedFiles } from './seed.js';

export interface TunnelOpenOptions {
  boxId: string;
  host: string;
  user: string;
  identity: string;
  boxSshDir: string;
}

export interface VzTunnels {
  /** Open the ControlMaster, or reuse a live one. */
  open(opts: TunnelOpenOptions): Promise<void>;
  /** Drop a dead master and its forwards, then open again (the address may have changed). */
  refresh(opts: TunnelOpenOptions): Promise<void>;
  /** `127.0.0.1:<local>` forwarding to the guest's `127.0.0.1:<remotePort>`. */
  forward(boxId: string, remotePort: number): Promise<number>;
  controlPath(boxId: string): string | undefined;
  /** Close the master even when this process never opened it (`boxSshDir` locates it). */
  close(boxId: string, boxSshDir: string): Promise<void>;
}

export interface VzSsh {
  exec(target: SshTargetArgs, cmd: string, opts?: SshExecOptions): Promise<SshExecResult>;
  upload(target: SshTargetArgs, localPath: string, remotePath: string): Promise<void>;
  download(target: SshTargetArgs, remotePath: string, localPath: string): Promise<void>;
  waitReady(target: SshTargetArgs, deadlineMs: number): Promise<boolean>;
  /** argv after `ssh` for an interactive attach. */
  argv(target: SshTargetArgs): string[];
}

export interface VzDeps {
  home: () => string;
  /** The built helper binary of a guest kind's bundle, for the current sources (builds on a miss). */
  helperBinary: (flavor: HelperFlavor, log?: (line: string) => void) => Promise<string>;
  spawnHelper: (opts: SpawnHelperOptions) => Promise<HelperClient>;
  probeHelper: (boxDir: string) => Promise<HelperProbe>;
  /** Copy-on-write clone (APFS `clonefile`). */
  cloneFile: (src: string, dst: string) => Promise<void>;
  writeSeedIso: (isoPath: string, files: SeedFiles) => Promise<void>;
  mintKey: (dir: string, comment: string) => Promise<MintedSshKey>;
  ssh: VzSsh;
  tunnels: VzTunnels;
}

/** `cp -c` is clonefile(2); node's COPYFILE_FICLONE falls back to a full copy on macOS. */
export async function cloneFileApfs(src: string, dst: string): Promise<void> {
  const r = await execa('cp', ['-c', src, dst], { reject: false, all: true });
  if (r.exitCode !== 0) {
    throw new Error(
      `vz: could not clone ${src} (the base and the boxes must be on one APFS volume): ${(r.all ?? '').trim()}`,
    );
  }
}

function sshTunnels(): VzTunnels {
  const mgr = new SshTunnelManager('vz');
  const toOpen = (o: TunnelOpenOptions) => ({
    boxId: o.boxId,
    vpsHost: o.host,
    vpsUser: o.user,
    identity: o.identity,
    boxSshDir: o.boxSshDir,
  });
  return {
    open: (o) => mgr.open(toOpen(o)),
    refresh: (o) => mgr.refresh(toOpen(o)),
    forward: (id, port) => mgr.forward(id, port),
    controlPath: (id) => mgr.controlPath(id),
    close: async (id, boxSshDir) => {
      if (!mgr.has(id)) mgr.registerExisting(id, { boxId: id, vpsHost: 'unused', boxSshDir });
      await mgr.close(id);
    },
  };
}

const opensshTransport: VzSsh = {
  exec: (t, cmd, opts) => sshExec(t, cmd, opts),
  upload: (t, l, r) => scpUpload(t, l, r, { timeoutMs: 300_000 }),
  download: (t, r, l) => scpDownload(t, r, l, { timeoutMs: 300_000 }),
  waitReady: (t, deadline) => waitForSsh(t, deadline, 1_000),
  argv: (t) => sshOptArgs(t),
};

/** `home` moves every vz path (bases, boxes, the helper cache, the prepared record) under it. */
export function defaultVzDeps(opts: { home?: string } = {}): VzDeps {
  const home = (): string => opts.home ?? homedir();
  return {
    home,
    helperBinary: async (flavor, log) =>
      (await ensureHelperBinary({ flavor, log, home: home() })).path,
    spawnHelper,
    probeHelper: (dir) => probeHelper(dir),
    cloneFile: cloneFileApfs,
    writeSeedIso,
    mintKey: mintSshKey,
    ssh: opensshTransport,
    tunnels: sshTunnels(),
  };
}
