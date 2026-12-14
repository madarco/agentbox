/**
 * Daytona-side implementation of the `Provider.prepare` hook (`agentbox
 * prepare --provider daytona`), on Daytona v2. One build, nothing booted:
 *
 *   1. Stage filtered tarballs of the host's agent static config (no auth
 *      tokens; those are uploaded per box at create).
 *   2. Generate a Dockerfile: `FROM` the published GHCR box image for this
 *      build context (or, when that tag is not published, the whole
 *      `Dockerfile.box` with its context files), then the seed layers and, for
 *      an `--agents` variant, the agent install layers.
 *   3. `images.buildFromContext` it in the image region and wait until ready.
 *      The image id is what `daytona-prepared.json` records and creates boot.
 *
 * Measured 2026-12-14: a `FROM <GHCR ref>` build with one RUN took 44 s; the
 * whole `Dockerfile.box` 135 s.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  BakeCleanupResult,
  BakeResource,
  BakeResourceEvent,
  PrepareOptions,
  PrepareResult,
} from '@agentbox/core';
import { daytonaImageRegionFor } from '@agentbox/config';
import {
  type AgentStaticStage,
  bakeSkillsStamp,
  skillsMatchForSkip,
  variantFingerprint,
  normalizeAgentSet,
  agentSetArg,
  resolveAgentSpec,
  resolveAgentInstall,
  renderAgentSettingEnv,
  type AgentSettingsMap,
  renderInstallRecipe,
  renderPackageInstall,
  registryRefForSha,
  DOCKER_CONTEXT_FILE_MAP,
} from '@agentbox/sandbox-core';
import { stageAllAgentStatic } from '@agentbox/sandbox-cloud';
import {
  deleteImageOrQueue,
  deleteImageQuietly,
  getClient,
  parseDaytonaSize,
  retryQueuedImageDeletes,
} from './backend.js';
import { reapDaytonaSuperseded } from './bake-reap.js';
import { resolveDaytonaCustomClaudeMd, resolveDockerfileContext } from './dockerfile-context.js';
import { ensureDaytonaEnvLoaded } from './env-loader.js';
import {
  computeDaytonaContextFingerprint,
  computeDockerBaseSha,
  preparedEntryFor,
  preparedVariantMatches,
  readPreparedDaytonaState,
  resolveDockerContextFilesForDaytona,
  writePreparedDaytonaState,
} from './prepared-state.js';
import { isDaytonaNotFound } from './retry.js';

/**
 * Default image name stem. Keyed on the first 12 chars of the build-context
 * fingerprint so a human (or an orphan sweep) can tell which context and agent
 * set an image belongs to. The bake appends a nonce: Daytona refuses a name
 * that is already taken, and a replaced image is deleted only after its
 * successor is recorded.
 */
export function defaultImageName(fingerprint: string | null, variantKey?: string): string {
  const stem = variantKey ? `agentbox-${variantKey.replaceAll(',', '-')}` : 'agentbox-base';
  if (fingerprint) return `${stem}-${fingerprint.slice(0, 12)}`;
  return `${stem}-${Math.floor(Date.now() / 1000).toString()}`;
}

/** Short, time-ordered suffix that keeps image names unique across bakes. */
export function nonce(): string {
  return Math.floor(Date.now() / 1000).toString(36);
}

/** Does the registry actually have this tag? Anonymous HEAD — no docker needed. */
export async function ghcrTagExists(ref: string): Promise<boolean> {
  // ghcr.io/<owner>/<path>:<tag>
  const m = /^ghcr\.io\/(.+):([^:]+)$/.exec(ref);
  if (!m) return true; // non-GHCR registry: don't pretend to know; let the bake try.
  const [, repo, tag] = m;
  try {
    const tokenRes = await fetch(
      `https://ghcr.io/token?scope=repository:${repo}:pull&service=ghcr.io`,
    );
    if (!tokenRes.ok) return false;
    const { token } = (await tokenRes.json()) as { token?: string };
    if (!token) return false;
    const res = await fetch(`https://ghcr.io/v2/${repo}/manifests/${tag}`, {
      method: 'HEAD',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: [
          'application/vnd.oci.image.index.v1+json',
          'application/vnd.oci.image.manifest.v1+json',
          'application/vnd.docker.distribution.manifest.list.v2+json',
          'application/vnd.docker.distribution.manifest.v2+json',
        ].join(','),
      },
    });
    return res.ok;
  } catch {
    // Network trouble is not "the tag is missing": let the build surface the
    // real error rather than silently building the whole Dockerfile.
    return true;
  }
}

/**
 * Copy the docker build-context files into `contextDir` at the paths
 * `Dockerfile.box` COPYs them from. A `ContextFile.rel` is the file map's
 * logical key (`scripts/agentbox-dockerd-start`), not that path
 * (`packages/sandbox-docker/scripts/agentbox-dockerd-start`): the map's
 * `staged` entry is the path inside the staged runtime context, which is the
 * one the Dockerfile names.
 */
export function stageDockerContextFiles(
  files: ReadonlyArray<{ rel: string; abs: string }>,
  contextDir: string,
): void {
  for (const f of files) {
    const staged = DOCKER_CONTEXT_FILE_MAP[f.rel]?.staged;
    if (!staged) throw new Error(`no staged path for docker context file '${f.rel}'`);
    const dest = join(contextDir, staged);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(f.abs, dest);
  }
}

/** Name of the generated Dockerfile inside the staged build context. */
const GENERATED_DOCKERFILE = 'Dockerfile.agentbox-daytona';

/**
 * Daytona build paths for a staged tool. The tarball is copied into the seed
 * build-context dir under `contextRel` (a RELATIVE name — the Daytona builder
 * only resolves COPY sources that map to a relative archive entry; an absolute
 * `addLocalFile` COPY silently fails to land), then COPYed to `remoteTar`.
 */
function daytonaSeedPaths(kind: AgentStaticStage['kind']): {
  contextRel: string;
  remoteTar: string;
} {
  return {
    contextRel: `agentbox-seed-${kind}.tar.gz`,
    remoteTar: `/tmp/agentbox-seed-${kind}.tar.gz`,
  };
}

/** Relative name the daytona CLAUDE.md overlay is staged under in the seed context dir. */
const DAYTONA_CLAUDE_MD_REL = 'agentbox-custom-CLAUDE.md';

/**
 * Build the appended Dockerfile commands for the seed bake. Every `COPY` source
 * is a RELATIVE name resolved against the seed build-context dir — the Daytona
 * builder drops absolute-source COPYs (they archive to a stripped relative entry
 * that the absolute source can't reference), so relative names are mandatory.
 * Runs as root (COPY drops files root-owned; chown -R + /etc/claude-code need
 * root), then restores `USER vscode` so the image keeps its default-user invariant.
 * Pure + exported for the regression test.
 */
export function buildDaytonaSeedCommands(
  usable: ReadonlyArray<Pick<AgentStaticStage, 'kind' | 'extractDir'>>,
): string[] {
  const cmds: string[] = [
    'USER root',
    `COPY ${DAYTONA_CLAUDE_MD_REL} /tmp/agentbox-custom-CLAUDE.md`,
    ...usable.map(
      (s) => `COPY ${daytonaSeedPaths(s.kind).contextRel} ${daytonaSeedPaths(s.kind).remoteTar}`,
    ),
    'RUN install -m 0644 /tmp/agentbox-custom-CLAUDE.md /etc/claude-code/CLAUDE.md && rm -f /tmp/agentbox-custom-CLAUDE.md',
    ...usable.map(
      (s) =>
        `RUN mkdir -p ${s.extractDir} && tar -xzf ${daytonaSeedPaths(s.kind).remoteTar} -C ${s.extractDir} --no-same-permissions --no-same-owner -m`,
    ),
  ];
  if (usable.length > 0) {
    // Own the extracted trees as the box user, then drop the staging tarballs.
    // ~/.agents is only present when the host had one (skills dir); guard it.
    cmds.push(
      'RUN chown -R vscode:vscode /home/vscode/.claude /home/vscode/.codex /home/vscode/.local' +
        ' && ( [ -d /home/vscode/.agents ] && chown -R vscode:vscode /home/vscode/.agents || true )' +
        ' && rm -f /tmp/agentbox-seed-*.tar.gz',
    );
  }
  cmds.push('USER vscode');
  return cmds;
}

/**
 * Dockerfile commands that install one agent set, appended after the seed
 * layers on a variant build.
 *
 * Appending the recipe to the SAME Dockerfile build gets the derived-layer
 * benefit: every instruction up to this point is byte-identical across
 * variants, so Daytona's builder layer cache serves them and only the agent
 * step is new.
 *
 * The recipes are the same `AGENT_SYNC_SPECS.install` data every other path
 * uses, so a baked agent and one added by `ensureAgentInstalled` land the same.
 */
export function buildDaytonaAgentCommands(
  agents: readonly string[],
  agentSettings: AgentSettingsMap = {},
): string[] {
  const cmds: string[] = [];
  for (const id of agents) {
    const spec = resolveAgentSpec(id);
    const install = resolveAgentInstall(spec.install, agentSettings[spec.id]);
    if (install.packages && install.packages.length > 0) {
      cmds.push('USER root', `RUN ${renderPackageInstall(install.packages)}`);
    }
    const settingEnv = renderAgentSettingEnv(agentSettings[spec.id]);
    const recipe = settingEnv + renderInstallRecipe(install.recipe);
    // `runAs: 'box-user'` is load-bearing: the native installers write into the
    // INVOKING user's ~/.local/bin, so a root RUN puts the binary in /root and
    // the box user never sees it.
    cmds.push(install.runAs === 'box-user' ? 'USER vscode' : 'USER root', `RUN ${recipe}`);
    if (install.postInstall) cmds.push('USER root', `RUN ${settingEnv}${install.postInstall}`);
    // Prove it landed on the BOX USER's PATH — an installer that exits 0
    // without a usable binary is a real failure mode, and a build failure here
    // beats a box that attaches to a session that died instantly.
    cmds.push('USER vscode', `RUN command -v ${spec.binary} >/dev/null`);
  }
  cmds.push('USER vscode');
  return cmds;
}

/**
 * Run `agentbox prepare --provider daytona`. Returns the baked image id as
 * `snapshotName` so the CLI can pin it into the project config.
 */
export async function prepareDaytona(opts: PrepareOptions): Promise<PrepareResult> {
  ensureDaytonaEnvLoaded();
  const log = opts.onLog ?? (() => {});
  const imageRegion = daytonaImageRegionFor(opts.location);
  const report = (event: BakeResourceEvent): void =>
    opts.onResource?.({ ...event, resource: { ...event.resource, region: imageRegion } });

  // Resources apply per box at create on v2, so a size no longer shapes the
  // bake. Still reject a malformed one here, where the user typed it.
  const sizeSpec = opts.size?.trim() || undefined;
  if (sizeSpec && !parseDaytonaSize(sizeSpec)) {
    throw new Error(
      `invalid --size '${sizeSpec}' for daytona: expected 'cpu-memory-disk', e.g. '4-8-20'.`,
    );
  }

  const agentSettings = opts.agentSettings ?? {};
  const agents = normalizeAgentSet(opts.agents);
  const variantKey = agentSetArg(agents);
  const derived = agents.length > 0;
  const rawFingerprint = await computeDaytonaContextFingerprint();
  // Fold the variant into the sha — the image name and the prepared-state
  // match both derive from it.
  // An overridden FROM image (`box.daytonaVmBaseImage`) is part of what is
  // baked; the default one is named by the docker context the sha already covers.
  const fromSalt = opts.vmBaseImage ? `\0from=${opts.vmBaseImage}` : '';
  const fingerprint = rawFingerprint
    ? {
        ...rawFingerprint,
        contextSha256: variantFingerprint(
          fromSalt
            ? createHash('sha256')
                .update(`${rawFingerprint.contextSha256}${fromSalt}`)
                .digest('hex')
            : rawFingerprint.contextSha256,
          { agentSettings, agents },
        ),
      }
    : rawFingerprint;
  // The skills this bake stages, recorded on the entry (NOT folded into the
  // fingerprint, which bake sharing compares across machines).
  const skillsStamp = await bakeSkillsStamp();
  const prepared = readPreparedDaytonaState();
  const priorEntry = preparedEntryFor(prepared, variantKey);
  const client = getClient();

  // Images a past bake could not delete because a box still used them.
  const pending = await retryQueuedImageDeletes();
  if (pending.deleted.length > 0) {
    log(`deleted ${String(pending.deleted.length)} replaced daytona image(s) no box uses any more`);
  }
  if (pending.waiting.length > 0) {
    log(
      `${String(pending.waiting.length)} replaced daytona image(s) still used by a box; ` +
        'they are deleted once those boxes are destroyed',
    );
  }

  if (
    !opts.force &&
    fingerprint &&
    priorEntry &&
    preparedVariantMatches(prepared, variantKey, fingerprint.contextSha256) &&
    skillsMatchForSkip(priorEntry, skillsStamp)
  ) {
    // Confirm the image still exists and is bootable before short-circuiting.
    try {
      const existing = await client.images.get(priorEntry.imageRef);
      if (existing.status === 'ready') {
        log(
          `daytona image '${existing.name ?? existing.id}' up to date ` +
            `(fingerprint ${fingerprint.contextSha256.slice(0, 12)}) — skipping rebuild ` +
            `(pass --force to override)`,
        );
        return { snapshotName: existing.id };
      }
      log(`recorded image '${priorEntry.imageRef}' is ${existing.status}; rebuilding`);
    } catch (err) {
      log(
        isDaytonaNotFound(err)
          ? `recorded image '${priorEntry.imageRef}' not found on Daytona; rebuilding`
          : 'recorded image lookup failed; rebuilding (pass --force to silence)',
      );
    }
  } else if (!opts.force && fingerprint && priorEntry?.contextSha256) {
    log(
      priorEntry.contextSha256 === fingerprint.contextSha256
        ? 'your skills changed since the last bake; rebuilding image'
        : `daytona build context changed (was ${priorEntry.contextSha256.slice(0, 12)}, ` +
            `now ${fingerprint.contextSha256.slice(0, 12)}); rebuilding image`,
    );
  }

  const ctx = resolveDockerfileContext();
  if (!ctx) {
    throw new Error(
      'could not locate AgentBox Dockerfile.box build context for the Daytona image. ' +
        'Set AGENTBOX_DOCKER_CONTEXT to the directory containing Dockerfile.box.',
    );
  }
  const daytonaClaudeMd = resolveDaytonaCustomClaudeMd();
  if (!daytonaClaudeMd) {
    throw new Error(
      'could not locate packages/sandbox-daytona/scripts/custom-system-CLAUDE.md ' +
        '(or its staged runtime/daytona/ copy). Ensure `pnpm -w build` ran so the ' +
        'CLI staging populated runtime/daytona/.',
    );
  }

  // The image every box builds FROM: an explicit override, else the GHCR image
  // CI publishes for this exact docker context.
  const dockerSha = await computeDockerBaseSha();
  const fromRef =
    opts.vmBaseImage ||
    (dockerSha ? registryRefForSha(dockerSha, opts.registry || undefined) : undefined);
  const published = fromRef ? await ghcrTagExists(fromRef) : false;
  if (opts.vmBaseImage && !published) {
    throw new Error(`box.daytonaVmBaseImage '${opts.vmBaseImage}' is not published.`);
  }

  const imageName =
    opts.name ?? `${defaultImageName(fingerprint?.contextSha256 ?? null, variantKey)}-${nonce()}`;
  const stages = await stageAllAgentStatic({
    hostWorkspace: opts.hostWorkspace,
    agents: agents.length === 0 ? undefined : agents,
  });
  // Surface staging warnings (codex Keychain landmine, etc.) before the
  // longer build kicks off.
  for (const s of stages) {
    for (const w of s.staged.warnings) log(w);
  }

  const contextDir = mkdtempSync(join(tmpdir(), 'agentbox-daytona-build-'));
  try {
    let dockerfile: string;
    if (published && fromRef) {
      log(`daytona: building '${imageName}' FROM ${fromRef} in ${imageRegion}`);
      dockerfile = `FROM ${fromRef}\n`;
    } else {
      // No published image for this context: a locally edited Dockerfile.box,
      // usually a contributor's. Build the whole thing on Daytona from exactly
      // the files the Dockerfile COPYs (the fingerprinted set).
      const files = resolveDockerContextFilesForDaytona();
      if (!files) {
        throw new Error('could not resolve the Dockerfile.box build context files.');
      }
      log(
        `daytona: no published box image for this build context (${fromRef ?? 'unknown'}); ` +
          `building the whole Dockerfile.box on Daytona (a few minutes)`,
      );
      stageDockerContextFiles(files, contextDir);
      dockerfile = `${readFileSync(ctx.dockerfile, 'utf8').trimEnd()}\n`;
    }

    // Seed files go in under RELATIVE names, which the appended COPY lines name.
    copyFileSync(daytonaClaudeMd, join(contextDir, DAYTONA_CLAUDE_MD_REL));
    const usable = stages.filter((s) => s.staged.tarballPath !== null);
    for (const s of usable) {
      copyFileSync(
        s.staged.tarballPath as string,
        join(contextDir, daytonaSeedPaths(s.kind).contextRel),
      );
    }
    const commands = [
      ...buildDaytonaSeedCommands(usable),
      ...(derived ? buildDaytonaAgentCommands(agents, agentSettings) : []),
    ];
    writeFileSync(join(contextDir, GENERATED_DOCKERFILE), `${dockerfile}${commands.join('\n')}\n`);

    // Only a name this bake minted goes on the ledger before the build: a
    // `--name` the user chose may already exist, and then cleanup would delete
    // THEIR image.
    if (!opts.name) report({ type: 'created', resource: { kind: 'image', id: imageName } });
    const started = await client.images.buildFromContext(contextDir, {
      dockerfile: GENERATED_DOCKERFILE,
      name: imageName,
      region: imageRegion,
      timeoutSeconds: 3600,
    });
    const image = await client.images.get(started.id, { wait: 'ready', timeoutSeconds: 3600 });
    if (image.status !== 'ready') {
      throw new Error(
        `daytona image build '${imageName}' ended ${image.status}${image.error ? `: ${image.error}` : ''}`,
      );
    }
    log(`daytona image '${imageName}' (${image.id}) is ready in ${image.region}`);
    if (fingerprint) {
      writePreparedDaytonaState({
        variant: variantKey,
        imageRef: image.id,
        contextSha256: fingerprint.contextSha256,
        ...skillsStamp,
        imageRegion: image.region,
      });
      log(`recorded daytona-prepared.json (fingerprint ${fingerprint.contextSha256.slice(0, 12)})`);
      // Reap the image this bake replaces — only after the replacement is
      // recorded, so a failed bake never leaves the user with no image.
      await reapDaytonaSuperseded({
        deleteSnapshot: async (ref) => {
          if ((await deleteImageOrQueue(ref)) === 'queued') {
            log(
              `daytona image ${ref} is still used by a box; it is deleted once that box is ` +
                'destroyed (or at the next prepare)',
            );
          }
        },
        entry: priorEntry,
        superseded: priorEntry?.imageRef,
        replacement: image.id,
        log,
      });
    }
    report({ type: 'released', resource: { kind: 'image', id: imageName } });
    return { snapshotName: image.id };
  } finally {
    await Promise.all(stages.map((s) => s.staged.cleanup()));
    rmSync(contextDir, { recursive: true, force: true });
  }
}

/**
 * Delete what an interrupted bake left on Daytona: an image still building or
 * never recorded in daytona-prepared.json. `snapshot` is the v0-era kind name,
 * still accepted from an old ledger.
 */
export async function cleanupDaytonaBakeResources(
  resources: BakeResource[],
  opts: { onLog?: (line: string) => void } = {},
): Promise<BakeCleanupResult> {
  const log = opts.onLog ?? (() => {});
  const result: BakeCleanupResult = { deleted: [], failed: [] };
  for (const r of resources) {
    try {
      if (r.kind === 'image' || r.kind === 'snapshot') {
        await deleteImageQuietly(r.id);
      } else if (r.kind === 'sandbox') {
        try {
          await getClient().delete(r.id, { timeoutSeconds: 120 });
        } catch (err) {
          if (!isDaytonaNotFound(err)) throw err;
        }
      } else {
        throw new Error(`unknown Daytona bake resource kind '${r.kind}'`);
      }
      log(`prepare-daytona: deleted ${r.kind} ${r.id}`);
      result.deleted.push(r);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log(`prepare-daytona: could not delete ${r.kind} ${r.id}: ${error}`);
      result.failed.push({ resource: r, error });
    }
  }
  return result;
}
