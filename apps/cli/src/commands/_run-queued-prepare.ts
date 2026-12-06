/**
 * Internal worker the relay's queue loop spawns (detached) to run a
 * `kind: 'prepare'` job — bake a provider's base image from the hub, streamed.
 * Hidden from `--help`.
 *
 * Unlike `_run-queued-job` (which creates a box), this calls
 * `provider.prepare({ onLog })` **directly** — NOT the CLI's `runPrepare`, which
 * `process.exit`s, prompts on a TTY, funnels progress into a clack spinner, and
 * discards the result. Every `onLog` line is written to the job log so the hub's
 * per-job SSE streams live progress, exactly like a create job. `provider.prepare`
 * writes the provider's prepared-state marker (`~/.agentbox/<provider>-prepared.json`),
 * which is what `isProviderConfigured` and the create path read — so no project
 * config pin is needed (and there's no project context for a hub bake anyway).
 */

import { Command } from 'commander';
import {
  boxImageConfigKey,
  isProviderKind,
  loadEffectiveConfig,
  resolveBoxSize,
  resolveDaytonaClass,
  resolvePrepareLocation,
  setConfigValue,
  allAgentSettings,
} from '@agentbox/config';
import { readJob, writeJob, type QueueJob } from '@agentbox/relay';
import { applyBakeResourceEvent } from '@agentbox/sandbox-core';
import { openCommandLog } from '@agentbox/cli-kit';
import { getProvider, isKnownProvider } from '../provider/registry.js';
import { parseProviderSpec } from '../provider/spec.js';
import { sharePreparedBase, tryAdoptPreparedBase } from '../control-plane/prepared-custody.js';
import { failText } from './_fail-text.js';
import { describeReapOutcome, reapBakeLedger } from '../lib/bake-reap.js';

export const runQueuedPrepareCommand = new Command('_run-queued-prepare')
  .description('internal: run a queued provider image-bake job (do not invoke directly)')
  .argument('<id>', 'queue job id (from ~/.agentbox/queue/<id>.json)')
  .option('--reap', 'delete the cloud resources an interrupted bake of this job left behind')
  .action(async (id: string, opts: { reap?: boolean }) => {
    const log = openCommandLog(`queue-${id}`);
    if (opts.reap) {
      await reapInterruptedBake(id, log);
      log.close();
      process.exit(0);
    }
    log.write(`prepare worker pid=${String(process.pid)} starting for job ${id}`);
    let job: QueueJob | null = null;
    try {
      job = await readJob(id);
      if (!job) {
        log.write(`FATAL: no manifest at id=${id}`);
        log.close();
        process.exit(64);
      }
      try {
        await runPrepareJob(job, log);
      } finally {
        // The provider's own failure path deletes what it can; whatever it
        // could not (or a provider with no failure cleanup at all) goes now.
        await cleanupLeftovers(id, log);
      }

      const done: QueueJob = {
        ...job,
        status: 'done',
        finishedAt: new Date().toISOString(),
        exitCode: 0,
      };
      await writeJob(done);
      log.write('done');
      log.close();
      process.exit(0);
    } catch (err) {
      log.write(`FAIL: ${failText(err)}`);
      if (job) {
        try {
          const failed: QueueJob = {
            ...job,
            status: 'failed',
            finishedAt: new Date().toISOString(),
            reason: err instanceof Error ? err.message : String(err),
            exitCode: 1,
          };
          await writeJob(failed);
        } catch {
          /* best-effort */
        }
      }
      log.close();
      process.exit(1);
    }
  });

type JobLog = ReturnType<typeof openCommandLog>;

async function cleanupLeftovers(id: string, log: JobLog): Promise<void> {
  try {
    const outcome = await reapBakeLedger({
      jobId: id,
      loadProvider: (name) => getProvider(name),
      log: (l) => log.write(l),
    });
    if (outcome.deleted.length + outcome.failed.length + outcome.unsupported.length > 0) {
      log.write(`bake cleanup: ${describeReapOutcome(outcome)}`);
    }
  } catch (err) {
    log.write(`bake cleanup failed (the next hub start retries): ${failText(err)}`);
  }
}

/**
 * `--reap`: the relay found this bake's worker gone (a hub restart killed it)
 * and already marked the job failed. Delete what its ledger lists and say so
 * on the job.
 */
async function reapInterruptedBake(id: string, log: JobLog): Promise<void> {
  log.write(`bake cleanup pid=${String(process.pid)} for interrupted job ${id}`);
  let summary: string;
  try {
    const outcome = await reapBakeLedger({
      jobId: id,
      loadProvider: (name) => getProvider(name),
      log: (l) => log.write(l),
    });
    summary = describeReapOutcome(outcome);
  } catch (err) {
    summary = `cleanup failed (the next hub start retries): ${failText(err)}`;
  }
  log.write(`bake cleanup: ${summary}`);
  const job = await readJob(id).catch(() => null);
  if (job && job.status === 'failed') {
    await writeJob({
      ...job,
      reason: `${(job.reason ?? 'interrupted').replace(/ Cleanup: .*$/su, '')} Cleanup: ${summary}.`,
    }).catch(() => {});
  }
}

async function runPrepareJob(job: QueueJob, log: JobLog): Promise<void> {
  const providerName = job.providerName;
  if (!isKnownProvider(providerName)) {
    throw new Error(`unknown provider '${providerName}'`);
  }
  const cwd = job.createOpts?.workspace || process.cwd();
  const cfg = await loadEffectiveConfig(cwd).catch(() => null);
  const eff = cfg?.effective;
  // Base-image registry override. Docker and vz pull from it (empty forces a local
  // build or bake); daytona's linux-vm bake MUST have it (a VM snapshot can only
  // boot from a published image).
  const registry =
    providerName === 'docker' || providerName === 'daytona' || providerName === 'vz'
      ? eff?.box.imageRegistry
      : undefined;
  const agentSettings = job.prepare?.agentSettings ?? (eff ? allAgentSettings(eff) : {});
  // Bake INPUTS: the CLI's per-invocation flags (on job.prepare) win; when a flag
  // is absent they fall back to the hub's effective config, so a `box.sizeDaytona`
  // / `box.daytonaClass` / `box.hetznerLocation` / `box.digitaloceanRegion` pin
  // bakes the same base the old local path did. `--build` forces a local docker
  // build (skip the registry pull).
  const allowPull = job.prepare?.build ? false : undefined;
  const size = job.prepare?.size || (eff ? resolveBoxSize(eff, providerName) : '') || undefined;
  const location = resolvePrepareLocation(providerName, job.prepare?.location, eff);
  const sandboxClass = providerName === 'daytona' && eff ? resolveDaytonaClass(eff) : undefined;
  const vmBaseImage =
    providerName === 'daytona' ? eff?.box.daytonaVmBaseImage || undefined : undefined;

  const provider = await getProvider(providerName);
  if (typeof provider.prepare !== 'function') {
    throw new Error(`provider '${providerName}' does not implement prepare`);
  }

  // A `docker:<alias>` spec bakes that specific remote-docker host (the hub's
  // per-host bake). parseProviderSpec pulls the host out; other providers ignore it.
  const remoteHost = parseProviderSpec(providerName).remoteHost;

  // A base is a provider-side snapshot any machine with the API key can boot,
  // so if the control box's custody already holds one baked from this exact
  // build context, adopt it instead of spending minutes re-baking it here.
  // A variant bake (`--agents claude`) is deliberately excluded: adoption
  // compares the agentless BASE fingerprint and knows nothing about agent
  // sets, so it would report "adopted" and skip the derived bake the user
  // actually asked for.
  const wantsVariant = (job.prepare?.agents ?? []).length > 0;
  if (!job.prepare?.force && !wantsVariant) {
    const adopted = await tryAdoptPreparedBase({
      provider,
      providerName,
      log: (l) => log.write(l),
    });
    if (adopted) {
      log.write(
        `prepared ${providerName}: adopted a shared base (identical build context, no bake)`,
      );
      return;
    }
  }

  log.write(`baking ${providerName} (force=${String(job.prepare?.force ?? false)})`);
  const result = await provider.prepare({
    name: job.prepare?.name,
    hostWorkspace: cwd,
    force: job.prepare?.force,
    allowPull,
    registry,
    agentSettings,
    ...(job.prepare?.agents ? { agents: job.prepare.agents } : {}),
    size,
    location,
    sandboxClass,
    vmBaseImage,
    ...(remoteHost ? { host: remoteHost } : {}),
    onLog: (line) => log.write(line),
    // On disk before the API call returns to us, so a kill at any point leaves
    // the next hub start a list of what to delete.
    onResource: (event) => {
      try {
        applyBakeResourceEvent(job.id, providerName, event);
      } catch (err) {
        log.write(
          `warning: could not record bake resource ${event.resource.kind}: ${failText(err)}`,
        );
      }
    },
  });
  log.write(
    result.snapshotName !== undefined
      ? `prepared ${providerName}: ${result.snapshotName}`
      : `prepared ${providerName}`,
  );

  // Pin the baked snapshot so create actually boots from it. Some providers
  // (daytona) resolve their base from the `box.image<Provider>` config key, not
  // from `<provider>-prepared.json` — so a bake that only wrote the marker would
  // leave create using the default Dockerfile path. Mirrors `runPrepare`'s pin,
  // but at GLOBAL scope: a hub bake is host-wide, not tied to a project dir (the
  // per-provider key is safe host-wide; the generic `box.image` is never touched).
  //
  // Never pin a VARIANT: `box.image<Provider>` is a single slot, so pinning the
  // claude snapshot there would make every box on this provider boot it,
  // including `agentbox codex`. Variants are addressed by the provider's own
  // per-variant prepared record instead, keyed off the box's agent set.
  if (result.snapshotName !== undefined && isProviderKind(providerName) && !wantsVariant) {
    const key = boxImageConfigKey(providerName);
    try {
      await setConfigValue('global', key, result.snapshotName, cwd);
      log.write(`pinned ${key}=${result.snapshotName} (global)`);
    } catch (err) {
      log.write(
        `warning: baked ${result.snapshotName} but failed to pin ${key}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Share the fresh bake so the other side (PC ⇄ control box) boots this same
  // base rather than building its own. Variants are not shared: the custody
  // record carries one base per provider, so pushing a derived snapshot would
  // overwrite the agentless base the other side depends on.
  if (!wantsVariant) await sharePreparedBase(providerName, (l) => log.write(l));
}
