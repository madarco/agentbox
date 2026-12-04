/**
 * Daytona-side implementation of the `Provider.prepare` hook (`agentbox
 * prepare --provider daytona`). One-time, user-triggered:
 *
 *   1. Stage filtered tarballs of the host's `~/.claude`, `~/.codex`, and
 *      `~/.local/share/opencode` static config (no auth tokens — those go on
 *      the per-org `agentbox-credentials` volume at create time).
 *   2. Build a layered Daytona `Image`: start from `Dockerfile.box`, then
 *      `.addLocalFile()` each staged tarball + `.runCommands()` to extract
 *      them into the right paths inside the image.
 *   3. Call `daytona.snapshot.create({ name, image }, { onLogs })` — Daytona
 *      runs the build server-side, registers the result as an org-scoped
 *      named snapshot, and returns when it's `active`.
 *
 * Replaces the old `agentbox daytona publish-snapshot` flow that
 * provisioned a sandbox + ran an in-sandbox bake + called the broken
 * `_experimental_createSnapshot`. The new path never provisions a sandbox.
 *
 * Source of truth for the public API:
 * https://www.daytona.io/docs/en/snapshots/
 */

import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Image } from '@daytona/sdk';
import type {
  BakeCleanupResult,
  BakeResource,
  BakeResourceEvent,
  PrepareOptions,
  PrepareResult,
} from '@agentbox/core';
import { providerWarning } from '@agentbox/core';
import { DAYTONA_VM_REGION, type DaytonaSandboxClass } from '@agentbox/config';
import {
  keptSupersededLine,
  mayReapSuperseded,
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
} from '@agentbox/sandbox-core';
import { stageAllAgentStatic } from '@agentbox/sandbox-cloud';
import {
  DAYTONA_DEFAULT_RESOURCES,
  isResourceLimitError,
  sizeOverQuotaMessage,
  daytonaBackend,
  getClient,
  parseDaytonaSize,
} from './backend.js';
import { resolveDaytonaCustomClaudeMd, resolveDockerfileContext } from './dockerfile-context.js';
import { ensureDaytonaEnvLoaded } from './env-loader.js';
import {
  bakeDaytonaVmBase,
  nonce,
  bakeDaytonaVmVariant,
  deleteSnapshotQuietly,
  VmBaseImageUnavailableError,
} from './prepare-vm.js';
import {
  computeDaytonaContextFingerprint,
  computeDockerBaseSha,
  readPreparedDaytonaState,
  writePreparedDaytonaState,
  preparedEntryFor,
  preparedVariantMatches,
} from './prepared-state.js';

/**
 * Default snapshot name. Keyed on the first 12 chars of the build-context
 * fingerprint so identical content produces the same snapshot name across
 * machines / CLI runs (idempotent): if the named snapshot already exists
 * on Daytona, prepare can short-circuit without uploading the build
 * context again. Falls back to a timestamp when fingerprinting fails
 * (partial dev rebuild).
 */
export function defaultSnapshotName(
  fingerprint: string | null,
  sizeKey?: string,
  sandboxClass?: DaytonaSandboxClass,
  variantKey?: string,
): string {
  // The size suffix keeps re-sized bakes from colliding on one name, so a
  // `--size 2-4-8` snapshot doesn't overwrite the `4-8-20` one. Same for the
  // class: a VM and a container snapshot of the same context are different
  // artifacts and cannot substitute for each other. Container stays unsuffixed
  // so existing snapshot names keep resolving.
  const suffix = `${sizeKey ? `-${sizeKey}` : ''}${sandboxClass === 'linux-vm' ? '-vm' : ''}`;
  // The agent set goes in the NAME, not a label: daytona's snapshot.create
  // accepts only name/image/resources/region, so unlike hetzner there is no
  // label to carry it and the name is the only channel that tells a human (or
  // an orphan sweep) which tier a snapshot belongs to.
  const stem = variantKey ? `agentbox-${variantKey.replaceAll(',', '-')}` : 'agentbox-base';
  if (fingerprint) return `${stem}-${fingerprint.slice(0, 12)}${suffix}`;
  return `${stem}-${Math.floor(Date.now() / 1000).toString()}${suffix}`;
}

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
 * layers on a container-class variant build.
 *
 * Daytona's container class has no `Image.fromSnapshot`, so a variant cannot
 * boot the base and re-snapshot the way linux-vm does. Appending the recipe to
 * the SAME Dockerfile build gets the derived-layer benefit a different way:
 * every instruction up to this point is byte-identical across variants, so
 * Daytona's builder layer-cache serves them and only the agent step is new.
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
 * Run `agentbox prepare --provider daytona`. Returns `{ snapshotName }` on
 * success so the CLI can pin it into the project config.
 */
export async function prepareDaytona(opts: PrepareOptions): Promise<PrepareResult> {
  ensureDaytonaEnvLoaded();
  const log = opts.onLog ?? (() => {});
  // Every daytona resource is addressed through a per-region client, so the
  // ledger carries the region the bake's client pointed at.
  const reportIn =
    (region: string) =>
    (event: BakeResourceEvent): void =>
      opts.onResource?.({ ...event, resource: { ...event.resource, region } });

  // Fingerprint the build context first so we can (a) name the snapshot
  // deterministically and (b) detect cache hits against the recorded
  // prepared state. Computed before staging so an early `null` (partial
  // dev rebuild) doesn't waste a tar staging cycle.
  const agentSettings = opts.agentSettings ?? {};

  // Bake-time resources. A `--size` / `box.sizeDaytona` like `4-8-20` sets the
  // snapshot's baked CPU/memory/disk (Daytona rejects resources on the create
  // snapshot path, so it MUST be set here). Normalize to a canonical
  // `cpu-memory-disk` string for the snapshot-name suffix + prepared-state so
  // `04-08-20` and `4-8-20` don't fork the cache.
  const sizeSpec = opts.size?.trim() || undefined;
  const sizeResources = sizeSpec ? parseDaytonaSize(sizeSpec) : undefined;
  if (sizeSpec && !sizeResources) {
    throw new Error(
      `invalid --size '${sizeSpec}' for daytona: expected 'cpu-memory-disk' GB, e.g. '4-8-20'.`,
    );
  }
  const sizeKey = sizeResources
    ? `${String(sizeResources.cpu)}-${String(sizeResources.memory)}-${String(sizeResources.disk)}`
    : undefined;

  // The class is fixed at bake time — a snapshot of one class cannot create a
  // sandbox of the other — so it belongs in the snapshot name and the cache key.
  let sandboxClass: DaytonaSandboxClass =
    opts.sandboxClass === 'container' ? 'container' : 'linux-vm';
  const rawFingerprint = await computeDaytonaContextFingerprint();
  // Fold the variant into the sha — the snapshot name and the prepared-state
  // match both derive from it.
  const agents = normalizeAgentSet(opts.agents);
  const variantKey = agentSetArg(agents);
  const derived = agents.length > 0;
  const fingerprint = rawFingerprint
    ? {
        ...rawFingerprint,
        contextSha256: variantFingerprint(rawFingerprint.contextSha256, {
          agentSettings,
          agents,
        }),
      }
    : rawFingerprint;
  // The skills this bake stages, recorded on the entry (NOT folded into the
  // fingerprint, which bake sharing compares across machines).
  const skillsStamp = await bakeSkillsStamp();
  // Not const: a linux-vm bake that finds no published base image downgrades to
  // container below, and must then drop the `-vm` suffix from its name.
  let snapshotName =
    opts.name ??
    defaultSnapshotName(fingerprint?.contextSha256 ?? null, sizeKey, sandboxClass, variantKey);

  const prepared = readPreparedDaytonaState();

  // A derived bake boots the agentless base, so that has to exist first — and
  // it must be a linux-vm one, since that is the only class we can boot and
  // re-snapshot.
  const baseEntry = preparedEntryFor(prepared, '');
  if (derived && !baseEntry) {
    throw new Error(
      'no daytona base snapshot to derive from — run `agentbox prepare --provider daytona` ' +
        'first, then re-run with --agents.',
    );
  }
  // A variant must be the SAME class as the base it derives from: a snapshot's
  // class is immutable and one class cannot make a sandbox of the other. Take
  // the class from the base rather than from config, so a `box.daytonaClass`
  // that disagrees with what was actually baked can't produce an unbootable
  // pairing. The two classes then derive by different mechanisms below.
  const baseClass: DaytonaSandboxClass = baseEntry?.extras?.class ?? 'container';
  if (derived) {
    sandboxClass = baseClass;
    snapshotName =
      opts.name ??
      defaultSnapshotName(fingerprint?.contextSha256 ?? null, sizeKey, sandboxClass, variantKey);
  }

  if (
    !opts.force &&
    fingerprint &&
    preparedVariantMatches(
      prepared,
      variantKey,
      fingerprint.contextSha256,
      sizeKey,
      sandboxClass,
    ) &&
    skillsMatchForSkip(preparedEntryFor(prepared, variantKey), skillsStamp)
  ) {
    // Confirm the snapshot still exists on Daytona before short-circuiting.
    // A "yes locally, no on the server" mismatch must rebuild.
    try {
      const existing = await getClient().snapshot.get(
        preparedEntryFor(prepared, variantKey)?.imageRef ?? snapshotName,
      );
      if (existing?.name) {
        log(
          `daytona snapshot '${existing.name}' up to date ` +
            `(fingerprint ${fingerprint.contextSha256.slice(0, 12)}) — skipping rebuild ` +
            `(pass --force to override)`,
        );
        return { snapshotName: existing.name };
      }
      log(
        `recorded snapshot '${prepared?.base?.imageRef ?? snapshotName}' not found on Daytona; rebuilding`,
      );
    } catch {
      log(`recorded snapshot lookup failed; rebuilding (pass --force to silence)`);
    }
  } else if (!opts.force && fingerprint && prepared?.base?.contextSha256) {
    const bakedSize = prepared.extras?.size;
    const bakedClass = prepared.extras?.class ?? 'container';
    const sameContext = prepared.base.contextSha256 === fingerprint.contextSha256;
    if (sameContext && bakedClass !== sandboxClass) {
      log(
        `daytona sandbox class changed (was ${bakedClass}, now ${sandboxClass}); rebuilding snapshot`,
      );
    } else if (sameContext && bakedSize !== sizeKey) {
      log(
        `daytona size changed (was ${bakedSize ?? 'default'}, now ${sizeKey ?? 'default'}); ` +
          `rebuilding snapshot`,
      );
    } else if (
      preparedEntryFor(prepared, variantKey)?.contextSha256 === fingerprint.contextSha256
    ) {
      // Same context for this variant: only its skills differ.
      log('your skills changed since the last bake; rebuilding snapshot');
    } else {
      log(
        `daytona build context changed (was ${prepared.base.contextSha256.slice(0, 12)}, ` +
          `now ${fingerprint.contextSha256.slice(0, 12)}); rebuilding snapshot`,
      );
    }
  }

  const ctx = resolveDockerfileContext();
  if (!ctx) {
    throw new Error(
      'could not locate AgentBox Dockerfile.box build context for the Daytona snapshot. ' +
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

  // Derived bake: boot the recorded agentless base, add one agent set,
  // re-snapshot. Much shorter than the base bake — the expensive parts (the
  // ~2 GB image pull, the setuid sudo repair, the image-ENV restore, the host
  // static config) are already in the snapshot we boot.
  if (derived && baseClass === 'linux-vm') {
    const baked = await bakeDaytonaVmVariant({
      client: getClient(opts.location ?? DAYTONA_VM_REGION),
      backend: daytonaBackend,
      baseSnapshot: baseEntry!.imageRef,
      snapshotName,
      agents,
      agentSettings,
      onLog: log,
      onResource: reportIn(opts.location ?? DAYTONA_VM_REGION),
    });
    if (fingerprint) {
      writePreparedDaytonaState({
        variant: variantKey,
        snapshotName: baked.snapshotName,
        contextSha256: fingerprint.contextSha256,
        ...skillsStamp,
        size: sizeKey,
        effectiveSize: baseEntry!.extras?.effectiveSize,
        class: 'linux-vm',
        // Inherit the base's recorded image env: `create` hands it to the
        // sandbox, and a variant boots the same rootfs.
        env: baseEntry!.extras?.env,
      });
      log(
        `recorded daytona-prepared.json (${variantKey}, fingerprint ${fingerprint.contextSha256.slice(0, 12)})`,
      );
    }
    reportIn(opts.location ?? DAYTONA_VM_REGION)({
      type: 'released',
      resource: { kind: 'snapshot', id: baked.snapshotName },
    });
    // Reap only THIS variant's predecessor, and only after the replacement is
    // recorded — a failed bake must never leave the user with no snapshot.
    const supersededEntry = preparedEntryFor(prepared, variantKey);
    const superseded = supersededEntry?.imageRef;
    if (superseded && superseded !== baked.snapshotName) {
      // Only a snapshot this machine baked (the record may be another hub's).
      const decision = mayReapSuperseded(supersededEntry);
      if (!decision.reap) {
        log(keptSupersededLine('daytona', superseded, decision));
      } else {
        log(`removing superseded ${variantKey} snapshot '${superseded}'`);
        await deleteSnapshotQuietly(getClient(opts.location ?? DAYTONA_VM_REGION), superseded);
      }
    }
    return { snapshotName: baked.snapshotName };
  }

  // A container-class variant falls through to the Dockerfile build below,
  // which appends the agent recipe as extra layers (see
  // `buildDaytonaAgentCommands`) — there is no `Image.fromSnapshot` to boot the
  // base from, so the builder's layer cache is what makes it cheap instead.
  if (!derived && sandboxClass === 'linux-vm') {
    const dockerBaseSha = await computeDockerBaseSha();
    if (!dockerBaseSha) {
      throw new Error(
        'could not fingerprint the docker build context, which names the published box image ' +
          'a linux-vm base must boot from. Ensure `pnpm -w build` ran, or set ' +
          '`agentbox config set box.daytonaClass container`.',
      );
    }
    try {
      const baked = await bakeDaytonaVmBase({
        client: getClient(opts.location ?? DAYTONA_VM_REGION),
        backend: daytonaBackend,
        regionId: opts.location ?? DAYTONA_VM_REGION,
        snapshotName,
        dockerBaseSha,
        registry: opts.registry,
        baseImage: opts.vmBaseImage,
        // Always explicit: a snapshot created with no `resources` gets Daytona's
        // 1 vCPU / 1 GiB / 3 GiB default, and the box image does not fit in 3 GiB
        // (the build dies mid-pull with a bare "internal error").
        resources: sizeResources ?? { ...DAYTONA_DEFAULT_RESOURCES },
        hostWorkspace: opts.hostWorkspace,
        claudeMdOverlay: daytonaClaudeMd,
        onLog: log,
        onResource: reportIn(opts.location ?? DAYTONA_VM_REGION),
      });
      if (fingerprint) {
        writePreparedDaytonaState({
          variant: '',
          snapshotName: baked.snapshotName,
          contextSha256: fingerprint.contextSha256,
          ...skillsStamp,
          size: sizeKey,
          // This path always sends explicit resources (see the `resources:` line
          // above), so the effective size is exactly what we asked for.
          effectiveSize: sizeKey ?? formatDaytonaSize(DAYTONA_DEFAULT_RESOURCES),
          class: 'linux-vm',
          env: baked.env,
        });
        log(
          `recorded daytona-prepared.json (fingerprint ${fingerprint.contextSha256.slice(0, 12)})`,
        );
      }
      reportIn(opts.location ?? DAYTONA_VM_REGION)({
        type: 'released',
        resource: { kind: 'snapshot', id: baked.snapshotName },
      });
      // Reap the snapshot this bake replaces. Only after the new one is recorded
      // — a failed bake must never leave the user with no base at all. Never the
      // one we just made, and never a container snapshot (a user who flips the
      // class back would want it).
      const supersededEntry = preparedEntryFor(prepared, '');
      const superseded = supersededEntry?.imageRef;
      if (
        superseded &&
        superseded !== baked.snapshotName &&
        prepared?.extras?.class === 'linux-vm'
      ) {
        // Only a snapshot this machine baked (the record may be another hub's).
        const decision = mayReapSuperseded(supersededEntry);
        if (!decision.reap) {
          log(keptSupersededLine('daytona', superseded, decision));
        } else {
          log(`removing superseded snapshot '${superseded}'`);
          await deleteSnapshotQuietly(getClient(opts.location ?? DAYTONA_VM_REGION), superseded);
        }
      }
      return { snapshotName: baked.snapshotName };
    } catch (err) {
      if (!(err instanceof VmBaseImageUnavailableError)) throw err;
      // No published image for this context (a locally edited Dockerfile.box is
      // the usual cause — a contributor, not an end user). Daytona cannot build
      // a VM from a Dockerfile, so the only thing we *can* bake is a container.
      log(
        providerWarning(
          `daytona: ${err.message} This usually means a locally modified Dockerfile.box. ` +
            `Daytona can't build a linux-vm base from a Dockerfile, so this base is a ` +
            `CONTAINER snapshot, not a linux-vm one — no pause/resume, and every box off it ` +
            `is a container. Set \`box.daytonaVmBaseImage\` to a published image to bake a VM.`,
        ),
      );
      sandboxClass = 'container';
      // Re-derive the name without the `-vm` suffix, or we'd register a
      // container snapshot under a name that advertises a VM.
      snapshotName =
        opts.name ?? defaultSnapshotName(fingerprint?.contextSha256 ?? null, sizeKey, sandboxClass);
    }
  }

  // Everything below builds a CONTAINER snapshot (the linux-vm paths returned
  // above; only the no-published-image fallback lands here). Never reuse a
  // name: Daytona refuses a duplicate outright ("Snapshot with name ... already
  // exists for this organization"), so a second `prepare --force` at the same
  // size — the exact move that re-bakes a bigger box — died on the collision
  // rather than replacing anything. The predecessor is reaped after the new
  // snapshot is recorded. Its delete is also async, so a name recreated right
  // after its predecessor was reaped can report `active` and still fail to
  // boot; a fresh name avoids that too. Determinism isn't lost that matters:
  // prepared state records whatever we pinned, and that is what skip-fast reads.
  if (!opts.name) snapshotName = `${snapshotName}-${nonce()}`;

  const stages = await stageAllAgentStatic({
    hostWorkspace: opts.hostWorkspace,
    agents: agents.length === 0 ? undefined : agents,
  });
  // Surface staging warnings (codex Keychain landmine, etc.) before the
  // longer build kicks off.
  for (const s of stages) {
    for (const w of s.staged.warnings) log(w);
  }

  // Seed build-context dir: the daytona CLAUDE.md + each staged tarball are
  // copied here under RELATIVE names so the appended `COPY <name>` sources map
  // to relative archive entries the Daytona builder actually reconstructs.
  // (An absolute `addLocalFile` COPY emits `COPY /abs/tmp/x` but archives the
  // entry as the stripped `abs/tmp/x` — the mismatch silently drops the layer.)
  let seedContextDir: string | null = null;
  try {
    // git-lfs (binary + `git lfs install --system`) is inherited for free from
    // Dockerfile.box, so an in-box checkout of an LFS repo smudges real content.
    // No daytona-specific overlay step is needed; the host-side object seeding
    // lives in sandbox-cloud's workspace-seed (seedCloneLfsObjects).
    let image: Image = Image.fromDockerfile(ctx.dockerfile);

    seedContextDir = mkdtempSync(join(tmpdir(), 'agentbox-daytona-seed-'));
    // Overlay the daytona-specific /etc/claude-code/CLAUDE.md on top of the
    // docker-shaped one baked by Dockerfile.box (daytona boxes have no host
    // .git/ bind-mount, so the in-box hint needs daytona-specific git wording).
    copyFileSync(daytonaClaudeMd, join(seedContextDir, DAYTONA_CLAUDE_MD_REL));

    const usable = stages.filter((s) => s.staged.tarballPath !== null);
    for (const s of usable) {
      copyFileSync(
        s.staged.tarballPath as string,
        join(seedContextDir, daytonaSeedPaths(s.kind).contextRel),
      );
    }

    image = image.dockerfileCommands(buildDaytonaSeedCommands(usable), seedContextDir);
    if (derived) {
      image = image.dockerfileCommands(buildDaytonaAgentCommands(agents, agentSettings));
    }

    // Region: a container snapshot registers wherever the client points (the
    // account default unless the user pinned `box.daytonaRegion`).
    const client = getClient(opts.location ?? '');
    // Always explicit, exactly like the linux-vm path: a snapshot created with
    // no `resources` gets Daytona's 1 vCPU / 1 GiB / 3 GiB default, and since
    // Daytona rejects `resources` on the create-from-snapshot call, every box
    // booted from it is stuck at 1 GiB with a 3 GiB disk for the snapshot's
    // whole life. That is under the box image itself, so an install step or a
    // real project's `pnpm install` dies with no signal but an OOM kill.
    const bakeResources = sizeResources ?? { ...DAYTONA_DEFAULT_RESOURCES };
    const bakeSizeKey = sizeKey ?? formatDaytonaSize(DAYTONA_DEFAULT_RESOURCES);
    log(`creating Daytona snapshot '${snapshotName}' (${bakeSizeKey})…`);
    const report = reportIn(opts.location ?? '');
    // Only a name this bake minted (nonce'd above) goes on the ledger before
    // the create: a `--name` the user chose may already exist, and then the
    // create fails on the collision and cleanup would delete THEIR snapshot.
    if (!opts.name) report({ type: 'created', resource: { kind: 'snapshot', id: snapshotName } });
    const snapshot = await createSnapshotOrExplainQuota(bakeResources, () =>
      client.snapshot.create(
        {
          name: snapshotName,
          image,
          resources: bakeResources,
          ...(opts.location ? { regionId: opts.location } : {}),
        },
        {
          onLogs: (chunk: string) => log(String(chunk).split('\n').filter(Boolean).join(' ')),
        },
      ),
    );
    log(`snapshot '${snapshot.name}' is ${snapshot.state ?? 'created'}`);
    if (fingerprint) {
      writePreparedDaytonaState({
        variant: variantKey,
        snapshotName: snapshot.name ?? snapshotName,
        contextSha256: fingerprint.contextSha256,
        ...skillsStamp,
        size: sizeKey,
        // This path always sends explicit resources (see `bakeResources`), so
        // the baked size is known. Still prefer what the API reports back when
        // it reports anything — that is the ground truth if Daytona ever clamps
        // a request — and fall back to what we asked for.
        effectiveSize: snapshotResourceKey(snapshot) ?? bakeSizeKey,
        class: 'container',
      });
      log(`recorded daytona-prepared.json (fingerprint ${fingerprint.contextSha256.slice(0, 12)})`);
      // Reap the snapshot this bake replaces — only after the replacement is
      // recorded, so a failed bake never leaves the user with no snapshot.
      // Matches the linux-vm path. Guarded on class: a user who flips
      // `box.daytonaClass` still has the other class's snapshot, which this
      // bake did not replace and cannot substitute for.
      const supersededEntry = preparedEntryFor(prepared, variantKey);
      const superseded = supersededEntry?.imageRef;
      const created = snapshot.name ?? snapshotName;
      if (superseded && superseded !== created && supersededEntry?.extras?.class === 'container') {
        // Only a snapshot this machine baked (the record may be another hub's).
        const decision = mayReapSuperseded(supersededEntry);
        if (!decision.reap) {
          log(keptSupersededLine('daytona', superseded, decision));
        } else {
          log(`removing superseded ${variantKey || 'base'} snapshot '${superseded}'`);
          await deleteSnapshotQuietly(getClient(opts.location ?? ''), superseded);
        }
      }
    }
    report({ type: 'released', resource: { kind: 'snapshot', id: snapshotName } });
    return { snapshotName: snapshot.name ?? snapshotName };
  } finally {
    await Promise.all(stages.map((s) => s.staged.cleanup()));
    if (seedContextDir) rmSync(seedContextDir, { recursive: true, force: true });
  }
}

/** `cpu-memory-disk` key for a resource triple, the form `extras.size` uses. */
/**
 * Both bake paths hit the same account ceiling, and the SDK reports it as a
 * validation error buried in an axios stack — see `isResourceLimitError`.
 */
async function createSnapshotOrExplainQuota<T>(
  requested: { cpu: number; memory: number; disk: number },
  create: () => Promise<T>,
): Promise<T> {
  try {
    return await create();
  } catch (err) {
    if (isResourceLimitError(err)) throw new Error(sizeOverQuotaMessage(requested, err));
    throw err;
  }
}

function formatDaytonaSize(r: { cpu: number; memory: number; disk: number }): string {
  return `${String(r.cpu)}-${String(r.memory)}-${String(r.disk)}`;
}

/**
 * Resources of a snapshot Daytona sized itself. Defensive: the SDK's snapshot
 * shape is not guaranteed to carry them, and this only feeds a warning string.
 */
function snapshotResourceKey(snapshot: unknown): string | undefined {
  const r = (snapshot as { resources?: { cpu?: number; memory?: number; disk?: number } })
    ?.resources;
  if (!r || typeof r.cpu !== 'number' || typeof r.memory !== 'number' || typeof r.disk !== 'number')
    return undefined;
  return formatDaytonaSize({ cpu: r.cpu, memory: r.memory, disk: r.disk });
}

/**
 * Delete what an interrupted bake left on Daytona: the throwaway bake sandbox
 * (it bills by the hour) and any snapshot still being built or never recorded
 * in daytona-prepared.json. Sandboxes first, so a snapshot is not held by one.
 */
export async function cleanupDaytonaBakeResources(
  resources: BakeResource[],
  opts: { onLog?: (line: string) => void } = {},
): Promise<BakeCleanupResult> {
  const log = opts.onLog ?? (() => {});
  const sorted = [...resources].sort(
    (a, b) => Number(a.kind !== 'sandbox') - Number(b.kind !== 'sandbox'),
  );
  const result: BakeCleanupResult = { deleted: [], failed: [] };
  const notFound = (err: unknown): boolean =>
    /not.?found|404/i.test(err instanceof Error ? err.message : String(err));
  for (const r of sorted) {
    try {
      const client = getClient(r.region ?? '');
      if (r.kind === 'sandbox') {
        try {
          const sb = await client.get(r.id);
          await sb.delete(120);
        } catch (err) {
          if (!notFound(err)) throw err;
        }
      } else if (r.kind === 'snapshot') {
        try {
          const snap = await client.snapshot.get(r.id);
          await client.snapshot.delete(snap);
        } catch (err) {
          if (!notFound(err)) throw err;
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
