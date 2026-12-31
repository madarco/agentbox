// A docker box's OWN credential file (docs/hot-switch-subscriptions-plan.md).
//
// An agent's config volume belongs to an account and is shared by every box on
// it, so a login written there moves all of them. Each box instead gets a host
// file bind-mounted over the agent's `credential.boxAbsPath`. Switching the box
// to another login is a write to that file, and the fan-out writes it for the
// boxes on the account.
//
// Writes go IN PLACE. A file bind pins the inode, so a tmp + rename on the host
// would leave the container reading the old file. Inside the box, claude's own
// rename onto the mount fails with EBUSY and it falls back to writing in place
// (measured), so its refreshes land here too, never in the volume.
//
// The bind sits on the credential file's dentry INSIDE the account volume,
// which every box on the account and every throwaway container on it share.
// Linux lets a rename or unlink over that dentry succeed in a mount namespace
// where it is no mountpoint, and then detaches the bind in every other one
// (measured on Docker Desktop and docker 29). So no process outside a box may
// replace the volume's credential file: our own writers go in place
// (`volumeCredentialWriteScript`), and a container that runs the agent on an
// account volume mounts the file over itself (`protectVolumeCredential`), so
// the agent's rename fails with EBUSY there too and it writes in place.
import { chmod, mkdir, open, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { BOX_USER } from '@agentbox/core';
import { resolveAgentSpec } from '@agentbox/sandbox-core';
import { localDockerRun, type DockerRun } from './docker-run.js';
import { boxRunDirFor, type BoxDirRef } from './sync/host-export.js';

/** Host path of `agent`'s per-box credential file. Throws for an agent without a credential. */
export function boxCredentialFile(box: BoxDirRef, agent: string): string {
  const cred = resolveAgentSpec(agent).credential;
  if (!cred) throw new Error(`agent '${agent}' declares no credential`);
  return join(boxRunDirFor(box), 'credentials', agent, basename(cred.boxRelPath));
}

/** `-v` spec mounting the per-box file over the agent's in-box credential path. */
export function boxCredentialMount(box: BoxDirRef, agent: string): string {
  const cred = resolveAgentSpec(agent).credential;
  if (!cred) throw new Error(`agent '${agent}' declares no credential`);
  return `${boxCredentialFile(box, agent)}:${cred.boxAbsPath}`;
}

/**
 * Write `content` into the box's own credential file, in place. Returns its path.
 *
 * Mode 0666 inside a 0700 dir: the box user is uid 1000, which is not the host
 * user on every Linux host (nor under rootless docker), and it must both read
 * the file and write its refreshes back. A bind ignores the host dir's mode, so
 * the dir keeps other host users out while the box can still write.
 */
export async function writeBoxCredentialFile(
  box: BoxDirRef,
  agent: string,
  content: string,
): Promise<string> {
  const file = boxCredentialFile(box, agent);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await chmod(dirname(file), 0o700).catch(() => {});
  const fh = await open(file, 'a+', 0o666).then(async (h) => {
    await h.close();
    return open(file, 'r+');
  });
  try {
    const data = Buffer.from(content, 'utf8');
    // One write covering the old length too: a shorter blob is padded with
    // spaces (JSON allows trailing whitespace), so a read between this write
    // and the truncate sees the whole new blob, never the new one plus the old
    // tail, and never an empty file (which the agent takes as logged out).
    const old = (await fh.stat()).size;
    const padded =
      data.length >= old ? data : Buffer.concat([data, Buffer.alloc(old - data.length, 0x20)]);
    await fh.write(padded, 0, padded.length, 0);
    await fh.truncate(data.length);
    await fh.chmod(0o666).catch(() => {});
  } finally {
    await fh.close();
  }
  return file;
}

/** Remove a box's per-box credential files (a failed create). Never throws. */
export async function removeBoxCredentialFiles(box: BoxDirRef): Promise<void> {
  await rm(join(boxRunDirFor(box), 'credentials'), { recursive: true, force: true }).catch(
    () => {},
  );
}

/**
 * Make the agent's credential path inside its config `volume` a regular file.
 *
 * The bake symlinks it into `~/.agentbox-creds` (the cloud credentials mount),
 * and docker copies that link into every new, empty volume. A bind mounted
 * over a symlink lands on the link's TARGET, so the agent's next save renames
 * a regular file over the link in the shared volume and never touches the
 * per-box file again. A regular file at the path is what the bind covers.
 */
export async function ensureVolumeCredentialIsFile(
  volume: string,
  image: string,
  agent: string,
  run: DockerRun = localDockerRun,
): Promise<void> {
  const cred = resolveAgentSpec(agent).credential;
  if (!cred) return;
  const f = `/v/${cred.boxRelPath}`;
  const r = await run([
    'run',
    '--rm',
    '--user',
    '0',
    '--entrypoint',
    'sh',
    '-v',
    `${volume}:/v`,
    image,
    '-c',
    `if [ -L '${f}' ] || [ ! -e '${f}' ]; then rm -f '${f}' && printf '{}\\n' > '${f}' && chown ${BOX_USER}:${BOX_USER} '${f}' && chmod 600 '${f}'; fi`,
  ]);
  if (r.exitCode !== 0) {
    throw new Error(
      `could not prepare ${agent}'s credential path in ${volume}: ${r.stderr.trim()}`,
    );
  }
}

/**
 * The shell script that writes stdin to the file `$1` of a volume without
 * replacing it, owned by `$2` when that is set. Pure.
 *
 * An existing regular file is rewritten IN PLACE (see the header): the new
 * blob, padded with spaces to the old length, is written over it, then it is
 * cut to the new length, so a reader in between sees the whole new blob (JSON
 * allows trailing whitespace) and never an empty file. A missing file or a
 * symlink (the bake's link into the cloud credentials mount) is replaced.
 */
export function volumeCredentialWriteScript(): string {
  return [
    'set -e',
    'f="$1"',
    'own="$2"',
    't="$f.agentbox-tmp.$$"',
    `trap 'rm -f "$t"' EXIT`,
    'umask 077',
    'mkdir -p "$(dirname "$f")"',
    'cat > "$t"',
    'if [ -f "$f" ] && [ ! -L "$f" ]; then',
    '  n=$(wc -c < "$t" | tr -d " ")',
    '  o=$(wc -c < "$f" | tr -d " ")',
    `  if [ "$o" -gt "$n" ]; then head -c "$((o - n))" /dev/zero | tr '\\0' ' ' >> "$t"; fi`,
    '  dd if="$t" of="$f" conv=notrunc 2>/dev/null',
    '  dd if=/dev/null of="$f" bs=1 seek="$n" 2>/dev/null',
    'else',
    '  rm -f "$f"',
    '  mv -f "$t" "$f"',
    'fi',
    '[ -z "$own" ] || chown "$own" "$f"',
    'chmod 600 "$f"',
  ].join('\n');
}

function assertSafeVolumeRel(rel: string): void {
  if (!/^[A-Za-z0-9._/-]+$/.test(rel) || rel.split('/').some((p) => p === '' || p === '..')) {
    throw new Error(`refusing to write an unsafe volume path: ${rel}`);
  }
}

/**
 * Write `content` into a docker volume's `rel` with
 * {@link volumeCredentialWriteScript}, owned by the box user. For any file a
 * box may have a bind on: an agent's credential file.
 */
export async function writeVolumeFileInPlace(
  volume: string,
  image: string,
  rel: string,
  content: string,
  run: DockerRun = localDockerRun,
): Promise<void> {
  assertSafeVolumeRel(rel);
  const r = await run(
    [
      'run',
      '--rm',
      '-i',
      '--user',
      '0',
      '--entrypoint',
      'sh',
      '-v',
      `${volume}:/dst`,
      image,
      '-c',
      volumeCredentialWriteScript(),
      'sh',
      `/dst/${rel}`,
      `${BOX_USER}:${BOX_USER}`,
    ],
    { input: content },
  );
  if (r.exitCode !== 0) {
    throw new Error(`could not write ${rel} into ${volume}: ${r.stderr.trim().slice(-300)}`);
  }
}

/**
 * `--mount` args that put an account volume's credential file over itself in
 * a container that mounts that volume at the agent's config dir. Pure.
 */
export function volumeCredentialSelfMount(volume: string, agent: string): string[] {
  const cred = resolveAgentSpec(agent).credential;
  if (!cred) return [];
  return [
    '--mount',
    `type=volume,src=${volume},dst=${cred.boxAbsPath},volume-subpath=${cred.boxRelPath}`,
  ];
}

/** `volume-subpath` needs Engine API 1.45 (docker 26). */
const MIN_SUBPATH_API = [1, 45] as const;

const subpathSupport = new WeakMap<DockerRun, Promise<boolean>>();

/** Whether the engine behind `run` supports `volume-subpath`, asked once per engine. */
export function engineSupportsVolumeSubpath(run: DockerRun = localDockerRun): Promise<boolean> {
  let p = subpathSupport.get(run);
  if (!p) {
    p = run(['version', '--format', '{{.Server.APIVersion}}'])
      .then((r) => {
        const m = /^(\d+)\.(\d+)/.exec(r.stdout.trim());
        if (r.exitCode !== 0 || !m) return false;
        const [maj, min] = [Number(m[1]), Number(m[2])];
        return (
          maj > MIN_SUBPATH_API[0] || (maj === MIN_SUBPATH_API[0] && min >= MIN_SUBPATH_API[1])
        );
      })
      .catch(() => false);
    subpathSupport.set(run, p);
  }
  return p;
}

/**
 * The docker args a container needs to run `agent` on its config `volume`
 * without detaching any box's credential bind (see the header): the credential
 * file, made a regular file first, mounted over itself. Empty for an agent
 * with no per-box file, or on an engine too old for `volume-subpath`, where
 * the container runs as before.
 */
export async function protectVolumeCredential(
  volume: string,
  image: string,
  agent: string,
  run: DockerRun = localDockerRun,
): Promise<string[]> {
  if (!hasBoxCredentialFile(agent)) return [];
  if (!(await engineSupportsVolumeSubpath(run))) return [];
  await ensureVolumeCredentialIsFile(volume, image, agent, run);
  return volumeCredentialSelfMount(volume, agent);
}

/** Whether `agent` gets a per-box credential file (`credential.bindMountable`). */
export function hasBoxCredentialFile(agent: string): boolean {
  return resolveAgentSpec(agent).credential?.bindMountable === true;
}

/**
 * What a per-box file starts as when the account's volume holds no login (a
 * box on a setup token or API key). Claude reads `{}` as plainly logged out and
 * leaves it alone (measured), so the env token still wins and a later switch to
 * a login can write the file. Another shape has no known-safe empty value, so
 * that agent gets no per-box file and keeps the volume's.
 */
export function emptyCredentialPlaceholder(agent: string): string | null {
  const cred = resolveAgentSpec(agent).credential;
  if (cred?.realShape === 'claude-oauth') return '{}\n';
  // opencode and pi read `{}` as no provider signed in (measured), and pi
  // writes `{}` itself on a first run.
  return cred?.bindMountable === true && cred.realShape === 'nonempty-json' ? '{}\n' : null;
}
