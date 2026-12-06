// Push a freshly signed-in login to the boxes on its account
// (docs/hot-switch-subscriptions-plan.md). A docker box reads its own
// credential file, not the account volume a login container writes, so a
// sign-in reaches running boxes only through this fan-out.
import { log, spinner } from '@clack/prompts';
import { DEFAULT_ACCOUNT_ID, boxOwningHubIsLocal, namedAccounts } from '@agentbox/core';
import {
  isRealAgentCredential,
  readCredentialBackup,
  readState,
  resolveAgentSpec,
  writeCredentialBackup,
} from '@agentbox/sandbox-core';
import { execa } from 'execa';
import { volumeSettingsTarget } from '@agentbox/sandbox-docker';
import { withHubClient } from '../control-plane/with-hub.js';

/**
 * Push the `agent` `id` account's stored login to every box on the account, through the
 * local hub (or, with `preferLocal: false`, the configured remote hub, which
 * owns its subscriptions).
 */
export async function fanOutLogin(
  agent: string,
  id: string,
  opts: { preferLocal: boolean; boxIds?: readonly string[] } = { preferLocal: true },
): Promise<void> {
  const s = spinner();
  s.start(
    `pushing ${agent} ${id} to ${opts.boxIds?.length ? opts.boxIds.join(', ') : 'its boxes'}`,
  );
  const r = await withHubClient(opts, (client) =>
    client.renewAccount(agent, id, opts.boxIds),
  ).catch((err: unknown) => {
    s.stop('fan-out failed');
    throw err;
  });
  if (!r) {
    s.stop('fan-out failed');
    return;
  }
  s.stop(
    `pushed to ${String(r.pushed)} target(s)${r.failed > 0 ? `, ${String(r.failed)} failed` : ''}`,
  );
  for (const line of r.output) {
    if (!line.startsWith('propagated ')) log.message(line);
  }
  if (r.failed > 0) process.exitCode = 1;
}

/** One hub's part of a renew: the account's id on that hub and, for `--box`, its boxes there. */
export interface RenewTarget {
  /** True: this machine's hub. False: the configured hub. */
  preferLocal: boolean;
  id: string;
  boxIds?: readonly string[];
}

/**
 * Which hubs a renew runs on (docs/plans/local-hub-exception-plan.md, decision
 * 7). Pure.
 *
 *   - no control box elsewhere (`remote` false): the one hub, as before;
 *   - a control box, `--box` given: each box on the hub that owns it, under the
 *     account's id on that hub (`hubId` there, `localId` here);
 *   - a control box, no `--box`: the control box, plus this machine's hub when
 *     it owns boxes here on the account (`localBoxes`).
 */
export function renewTargets(o: {
  remote: boolean;
  preferLocal: boolean;
  hubId: string;
  localId: string;
  localBoxes: number;
  boxes?: readonly { id: string; local: boolean }[];
}): RenewTarget[] {
  const withBoxes = (t: RenewTarget, ids?: readonly string[]): RenewTarget =>
    ids ? { ...t, boxIds: ids } : t;
  if (!o.remote) {
    return [
      withBoxes(
        { preferLocal: o.preferLocal, id: o.hubId },
        o.boxes?.map((b) => b.id),
      ),
    ];
  }
  const remote: RenewTarget = { preferLocal: false, id: o.hubId };
  const local: RenewTarget = { preferLocal: true, id: o.localId };
  if (o.boxes) {
    const there = o.boxes.filter((b) => !b.local).map((b) => b.id);
    const here = o.boxes.filter((b) => b.local).map((b) => b.id);
    return [
      ...(there.length ? [withBoxes(remote, there)] : []),
      ...(here.length ? [withBoxes(local, here)] : []),
    ];
  }
  return o.localBoxes > 0 ? [remote, local] : [remote];
}

/** Run {@link fanOutLogin} on each target in turn. */
export async function fanOutLoginTo(agent: string, targets: readonly RenewTarget[]): Promise<void> {
  for (const t of targets) {
    await fanOutLogin(agent, t.id, {
      preferLocal: t.preferLocal,
      ...(t.boxIds ? { boxIds: t.boxIds } : {}),
    });
  }
}

/**
 * Boxes on the `agent` `id` account that this machine's hub owns (a vz VM, a
 * docker box), from `~/.agentbox/state.json`. Adopted control-box boxes sit
 * there too, so count by the ownership predicate.
 */
export async function localBoxesOnAccount(agent: string, id: string): Promise<number> {
  const state = await readState().catch(() => ({ boxes: [] }));
  return state.boxes.filter(
    (b) =>
      boxOwningHubIsLocal(b) &&
      (!b.agents || b.agents.includes(agent)) &&
      (namedAccounts(b.accounts)?.[agent] ?? DEFAULT_ACCOUNT_ID) === id,
  ).length;
}

/** The default login as its shared volume holds it, or null (no volume, no image yet). */
export async function readDefaultVolumeLogin(agent: string, image: string): Promise<string | null> {
  const spec = resolveAgentSpec(agent);
  if (!spec.credential) return null;
  return volumeSettingsTarget(spec.dockerVolume, image, spec.dockerVolume)
    .readText(spec.credential.boxRelPath)
    .catch(() => null);
}

/**
 * The shell script that writes stdin to `/dst/<rel>` atomically: a temp file
 * beside it, owned and moded, then renamed over it. A box reading the file
 * (claude re-reads it before every request) never sees half a login. Pure.
 */
export function atomicVolumeWriteScript(rel: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(rel) || rel.split('/').some((p) => p === '' || p === '..')) {
    throw new Error(`refusing to write an unsafe volume path: ${rel}`);
  }
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  return [
    'set -e',
    ...(dir ? [`mkdir -p '/dst/${dir}'`] : []),
    `t='/dst/${rel}.tmp.'$$`,
    'cat > "$t"',
    'chown 1000:1000 "$t"',
    'chmod 600 "$t"',
    `mv -f "$t" '/dst/${rel}'`,
  ].join('; ');
}

/** Write `content` into a docker volume's `rel` atomically (see {@link atomicVolumeWriteScript}). */
export async function writeVolumeFileAtomic(
  volume: string,
  image: string,
  rel: string,
  content: string,
): Promise<void> {
  const r = await execa(
    'docker',
    [
      'run',
      '--rm',
      '-i',
      '--user',
      '0',
      '-v',
      `${volume}:/dst`,
      image,
      'sh',
      '-c',
      atomicVolumeWriteScript(rel),
    ],
    { input: content, reject: false },
  );
  if (r.exitCode !== 0) throw new Error(`could not write ${rel} into ${volume}`);
}

/**
 * Run a step after a login is already stored: its failure is logged, never
 * thrown, so the sign-in still ends signed in and is fanned out.
 */
export async function bestEffort(
  what: string,
  fn: () => Promise<unknown>,
  log: (line: string) => void,
): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (err) {
    log(
      `${what} failed (the login is stored): ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/**
 * Store a freshly signed-in default login: into the agent's shared volume
 * (what later default boxes seed from), atomically, and the default login's
 * backup (what the fan-out pushes). False when `content` is not a real login.
 * `volume: false` stores the backup only: on a machine whose docker holds no
 * shared volume boxes mount (a control box), the backup is all there is.
 */
export async function storeDefaultLogin(
  agent: string,
  image: string,
  content: string,
  opts: { volume?: boolean } = {},
): Promise<boolean> {
  const spec = resolveAgentSpec(agent);
  if (!spec.credential || !isRealAgentCredential(spec.id, content)) return false;
  if (opts.volume !== false) {
    await writeVolumeFileAtomic(spec.dockerVolume, image, spec.credential.boxRelPath, content);
  }
  // The person just signed this login in: it replaces the stored one.
  if ((await readCredentialBackup(spec.id)) !== content) {
    await writeCredentialBackup(spec.id, content);
  }
  return true;
}

/**
 * Remove a docker volume, best effort (a scratch one a sign-in used). Retried
 * for a few seconds: a just-killed `docker run --rm` still holds it while its
 * container is torn down.
 */
export async function removeDockerVolume(volume: string, attempts = 10): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    const r = await execa('docker', ['volume', 'rm', '-f', volume], { reject: false });
    if (r.exitCode === 0) return true;
    await new Promise((res) => setTimeout(res, 1_000));
  }
  return false;
}

/**
 * After a sign-in of the default login: when its shared volume now holds a
 * different, real login than `before`, the sign-in completed (a headless start
 * that only printed a URL changed nothing). Store it as the default login,
 * which is what the fan-out pushes, and say whether it changed.
 */
export async function captureDefaultLogin(
  agent: string,
  image: string,
  before: string | null,
): Promise<boolean> {
  const spec = resolveAgentSpec(agent);
  if (!spec.credential) return false;
  const after = await readDefaultVolumeLogin(agent, image);
  if (after === null || after === before || !isRealAgentCredential(spec.id, after)) return false;
  // The person just signed this login in, so it replaces the stored one even
  // when it is another identity (no newest-wins or identity gate here).
  if ((await readCredentialBackup(spec.id)) !== after) {
    await writeCredentialBackup(spec.id, after);
  }
  return true;
}

/** Push the default login to the boxes on `default`, when there are any. */
export async function fanOutDefaultLogin(agent: string): Promise<void> {
  const id = resolveAgentSpec(agent).id;
  const boxes = (await readState()).boxes.filter(
    (b) =>
      (!b.agents || b.agents.includes(id)) &&
      (namedAccounts(b.accounts)?.[id] ?? DEFAULT_ACCOUNT_ID) === DEFAULT_ACCOUNT_ID,
  );
  if (boxes.length === 0) return;
  await fanOutLogin(id, DEFAULT_ACCOUNT_ID);
}
