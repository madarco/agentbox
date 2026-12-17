import { log } from '@clack/prompts';
import { AGENT_SYNC_SPECS } from '@agentbox/sandbox-core';
import type { BoxRecord } from '@agentbox/core';
import { type AgentStatusEntry } from '@agentbox/ctl';
import { normalizeAgentStatus, pickPrimaryAgent } from '@agentbox/core';
import { Command } from 'commander';
import { resolveBoxOrExit } from '../box-ref.js';
import {
  AGENT_WAIT_STATES,
  derivedAgentState,
  isAgentWaitState,
  type AgentWaitState,
} from '../lib/wait/agent-state.js';
import {
  answerKeystrokes,
  isTuiId,
  mintTuiId,
  parseTuiId,
  resolveQuestionOption,
  type AgentKind,
  type AnswerStep,
} from '../lib/agent-answer.js';
import { resolveDriveSession } from '../lib/drive/session.js';
import { sendKey, sendLiteral } from '../lib/drive/tmux.js';
import { providerForBox } from '../provider/registry.js';
import { collect } from '../lib/collect.js';
import { withCleanStdout, type MachineOutput } from '../lib/machine-output.js';
import {
  classifyHubFailure,
  runAgentWait,
  type WaitNotice,
  type WaitTarget,
} from '../lib/wait/agent-wait.js';
import { EXIT_HUB_UNREACHABLE } from '../control-plane/with-hub.js';
import { resolveBoxPromptSource, type BoxPromptSource } from '../control-plane/box-plane.js';
import { resolveHubApiClient } from './control-plane.js';
import { HubApiError } from '../control-plane/hub-api-client.js';
import { loadEffectiveConfig } from '@agentbox/config';
import { remoteHubConfigured } from '../control-plane/remote-hub.js';
import { handleLifecycleError } from './_errors.js';
import { agentPluginCommands } from './agent-plugin.js';

const DEFAULT_WAIT_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * Cap on a single agent-state read. Without one a half-open socket (a killed
 * hub still holding the connection) hangs the caller forever — for `wait-for`
 * that means never re-checking its own deadline.
 */
const READ_TIMEOUT_MS = 10_000;
/** Bounded retry for the ONE-SHOT readers, so they don't flake on a hub restart. */
const ONE_SHOT_RETRY_DELAYS_MS = [250, 500, 1000];

export const agentCommand = new Command('agent').description(
  "Query and wait on the in-box coding agent's state, and manage installed agent packages.",
);

// add / list / remove — externally-installed agents. Separate module because it
// is a different concern from the state queries below, sharing only the noun.
for (const cmd of agentPluginCommands()) agentCommand.addCommand(cmd);

interface BoxRefOpts {
  json?: boolean;
  /** Which agent to read; default is the box's most active. */
  agent?: string;
}

const agentStateCommand = new Command('state')
  .description("Print an agent's current activity state for a box (or full status with --json).")
  .argument('[box]', 'box ref (default: only box in this project)')
  .option('--json', 'emit the full agent status payload as JSON')
  .option('--agent <id>', "which agent's state to read (default: the box's most active agent)")
  .action(async (boxRef: string | undefined, opts: BoxRefOpts) => {
    // Everything but the state line goes to stderr: this command's stdout IS
    // the value a script captures. See lib/machine-output.ts.
    await withCleanStdout(async (out) => {
      try {
        const box = await resolveBoxOrExit(boxRef);
        // The status snapshot lives on whichever hub owns the box (its relay writes
        // status.json), so read it through the owning hub — a box on a control box
        // has no snapshot on this laptop's disk.
        const claude = await fetchAgentClaude(box, opts.agent);
        if (claude === HUB_ERROR) return; // withHubClient reported + set the exit code
        if (claude === HUB_NOT_FOUND) {
          reportAgentBoxNotFound(out, box, opts.json === true);
          return;
        }
        if (opts.json === true) {
          out.emit(JSON.stringify(claude ?? null) + '\n');
          return;
        }
        if (!claude) {
          log.info('no status snapshot yet for this box (hooks may not have fired)');
          return;
        }
        out.emit(statusDisplay(claude) + '\n');
      } catch (err) {
        handleLifecycleError(err);
      }
    });
  });

interface WaitForOpts {
  timeout?: string;
  json?: boolean;
  /** Which agent to wait on; default is the box's most active. */
  agent?: string;
  /** Repeatable `--box`: wait on several boxes at once, first match wins. */
  box: string[];
}

const agentWaitForCommand = new Command('wait-for')
  .description(`Block until the agent reaches a state. One of: ${AGENT_WAIT_STATES.join(' | ')}.`)
  .argument('<state>', `target state: ${AGENT_WAIT_STATES.join(' | ')}`)
  .argument('[box]', 'box ref (default: only box in this project)')
  .option('--timeout <ms>', `wall-clock cap (default: ${String(DEFAULT_WAIT_TIMEOUT_MS)})`)
  .option('--json', 'emit the matched agent payload as JSON')
  .option('--agent <id>', "which agent's state to read (default: the box's most active agent)")
  .option(
    '--box <ref>',
    'box to wait on; repeatable — the wait returns as soon as ANY of them matches',
    collect,
    [] as string[],
  )
  .action(async (state: string, boxRef: string | undefined, opts: WaitForOpts) => {
    await withCleanStdout(async (out) => {
      try {
        if (!isAgentWaitState(state)) {
          log.error(`unknown state '${state}' (one of: ${AGENT_WAIT_STATES.join(', ')})`);
          process.exitCode = 2;
          return;
        }
        if (boxRef !== undefined && opts.box.length > 0) {
          log.error('pass the box as an argument OR with --box (repeatable), not both');
          process.exitCode = 2;
          return;
        }
        const target: AgentWaitState = state;
        const timeoutMs =
          opts.timeout !== undefined
            ? parsePositiveInt(opts.timeout, '--timeout')
            : DEFAULT_WAIT_TIMEOUT_MS;

        // Resolve every box's owning hub ONCE, and sequentially: there is no
        // in-process lock around the local-hub autostart, so resolving N boxes
        // in parallel would fire N `ensureHub` calls (and N spinners).
        const refs = opts.box.length > 0 ? opts.box : [boxRef];
        const sources = new Map<string, BoxPromptSource>();
        const targets: WaitTarget<BoxRecord>[] = [];
        for (const ref of refs) {
          const box = await resolveBoxOrExit(ref);
          // Dedupe on the TARGET list, not on `sources`: a target whose hub was
          // unreachable at resolve time has no source yet and would otherwise be
          // added twice when the same box is named twice.
          if (targets.some((t) => t.id === box.id)) continue;
          const resolved = await resolveWaitSource(box);
          if (resolved.kind === 'unauthorized') {
            // Fatal by design: a rejected credential is not something waiting
            // longer can fix, and the wait would otherwise poll a hub it can
            // never read.
            process.exitCode = 3;
            return;
          }
          // An UNREACHABLE hub is not terminal here — it is the very thing this
          // wait exists to ride out. Starting a wait a second after `hub restart`
          // must behave like losing the hub mid-wait: the target goes in without
          // a source, `read` fails transiently, and `onStale` re-resolves (which
          // restarts a local hub that died). Exiting 7 here would also contradict
          // what 7 means — "gone for the whole window" — drop the other targets,
          // and give a --json caller no envelope at all.
          if (resolved.kind === 'ok') sources.set(box.id, resolved.source);
          targets.push({ id: box.id, name: box.name, box });
        }
        // Only a multi-box wait names the box in its output — a single-box wait
        // keeps the contract every existing script reads.
        const multi = targets.length > 1;

        // Polls rather than subscribing. `/api/v1/boxes/:id/stream` does carry
        // `box-status`, but one cadence covering N boxes beats one long-lived
        // socket per box, and the loop's own retry is what has to survive a hub
        // restart either way (a stream would need the same logic around it).
        const result = await runAgentWait<BoxRecord>({
          targets,
          state: target,
          timeoutMs,
          read: (t) =>
            agentClaudeFrom(sourceFor(sources, t.id), t.box.id, opts.agent, READ_TIMEOUT_MS),
          // A hub that went away for good (a local hub that died) is re-resolved,
          // which restarts it. Re-checking the plane matters: an unauthenticated
          // one degrades to the LOCAL hub, which would answer `null` forever.
          onStale: async (t) => {
            const resolved = await resolveWaitSource(t.box);
            if (resolved.kind !== 'ok') return resolved.kind;
            sources.set(t.id, resolved.source);
            return 'ok';
          },
          onNotice: (n) => noteWaitTransition(n, multi),
        });

        if (result.kind === 'matched') {
          // Explicit: a transient failure the wait RECOVERED from may have set a
          // code on the way through (reportedUnauthenticatedPlane does), and a
          // match must not inherit it.
          process.exitCode = 0;
          emitMatch(out, result.target, result.entry, opts.json === true, multi);
          return;
        }
        if (result.kind === 'fatal') {
          if (result.reason === 'not-found') {
            log.error(`box ${result.target.name} was not found on the hub that owns it.`);
            process.exitCode = 2;
          } else {
            log.error(
              `the hub rejected the credential while waiting on ${result.target.name}: ${result.message}`,
            );
            process.exitCode = 3;
          }
          return;
        }
        const names = targets.map((t) => t.name);
        if (result.kind === 'unreachable') {
          if (opts.json === true) {
            out.emit(
              JSON.stringify({
                matched: false,
                elapsedMs: result.elapsedMs,
                unreachable: true,
                error: result.lastError,
                ...(multi ? { boxes: names } : {}),
              }) + '\n',
            );
          } else {
            log.error(
              `no answer from the hub for ${names.join(', ')} within ${String(timeoutMs)}ms ` +
                `(last error: ${result.lastError}) — the agent's state is unknown, not unmatched`,
            );
          }
          process.exitCode = EXIT_HUB_UNREACHABLE;
          return;
        }
        if (opts.json === true) {
          out.emit(
            JSON.stringify({
              matched: false,
              elapsedMs: result.elapsedMs,
              ...(multi ? { boxes: names } : {}),
            }) + '\n',
          );
        } else {
          log.error(`agent did not reach '${target}' within ${String(timeoutMs)}ms`);
        }
        process.exitCode = 1;
      } catch (err) {
        handleLifecycleError(err);
      }
    });
  });

type ResolvedWaitSource =
  | { kind: 'ok'; source: BoxPromptSource }
  | { kind: 'unreachable' }
  | { kind: 'unauthorized' };

/**
 * The hub that owns a box, for the wait loop.
 *
 * Reports rather than exits, and deliberately does NOT set an exit code: this
 * runs again mid-wait (the re-resolve that restarts a dead local hub), and a
 * code set by a failure the wait then recovered from would be the code the
 * whole command exited with. The caller maps the final outcome.
 *
 * Two failures, kept apart: a hub we couldn't bring up is worth waiting on, a
 * plane we hold no key for never will be. The latter also matters because
 * `resolveBoxPromptSource` silently falls back to the LOCAL hub for it, which
 * would answer `{claude: null}` for the full timeout and then report the agent
 * "did not reach" a state nobody ever asked about.
 */
async function resolveWaitSource(box: BoxRecord): Promise<ResolvedWaitSource> {
  const source = await resolveBoxPromptSource(box);
  if (!source) {
    // Not `log.error`: on the wait path this is a retryable condition the loop
    // reports through `onNotice`, and an error line at resolve time read as a
    // verdict the wait had not reached yet.
    return { kind: 'unreachable' };
  }
  if (reportedUnauthenticatedPlane(source)) return { kind: 'unauthorized' };
  return { kind: 'ok', source };
}

/**
 * The hub client for a target, or a throw the wait loop classifies as transient.
 *
 * A missing entry is a normal state, not a bug: a target whose hub was already
 * down when the wait started has no source until `onStale` re-resolves one. The
 * throw is how that tick is reported as a failed read.
 */
function sourceFor(sources: Map<string, BoxPromptSource>, id: string): BoxPromptSource {
  const source = sources.get(id);
  if (!source) throw new Error('no hub reachable for this box yet');
  return source;
}

/**
 * One line when a box's hub goes away, one when it comes back — on stderr, and
 * never per tick. A silent 50-minute wait that turns out to have been talking
 * to nothing is the failure this whole path exists to prevent.
 */
function noteWaitTransition(notice: WaitNotice<BoxRecord>, multi: boolean): void {
  const who = multi ? ` for ${notice.target.name}` : '';
  if (notice.kind === 'unreachable') {
    process.stderr.write(
      `note: hub unreachable${who} (${notice.message}) — retrying until the timeout\n`,
    );
    return;
  }
  process.stderr.write(`note: hub reachable again${who} — still waiting\n`);
}

const agentGetPlanQuestionCommand = new Command('get-plan-question')
  .description(
    'Print the active ExitPlanMode plan body or AskUserQuestion content (whichever is current).',
  )
  .argument('[box]', 'box ref (default: only box in this project)')
  .option('--json', 'emit the structured payload as JSON instead of a human render')
  .option('--agent <id>', "which agent's state to read (default: the box's most active agent)")
  .action(async (boxRef: string | undefined, opts: BoxRefOpts) => {
    await withCleanStdout(async (out) => {
      try {
        const box = await resolveBoxOrExit(boxRef);
        const claude = await fetchAgentClaude(box, opts.agent);
        if (claude === HUB_ERROR) return; // withHubClient reported + set the exit code
        if (claude === HUB_NOT_FOUND) {
          reportAgentBoxNotFound(out, box, opts.json === true);
          return;
        }
        if (opts.json === true) {
          out.emit(JSON.stringify(claude?.plan ?? claude?.question ?? null) + '\n');
          return;
        }
        if (claude?.plan) {
          out.emit(claude.plan.plan + '\n');
          return;
        }
        if (claude?.question) {
          for (const q of claude.question.questions) {
            out.emit(`${q.question}\n`);
            for (const o of q.options) {
              out.emit(`  - ${o.label}${o.description ? ` — ${o.description}` : ''}\n`);
            }
          }
          return;
        }
        log.info('no pending plan or question for this box');
        process.exitCode = 1;
      } catch (err) {
        handleLifecycleError(err);
      }
    });
  });

interface ApprovalsOpts {
  json?: boolean;
  wait?: string;
}

const agentApprovalsCommand = new Command('approvals')
  .description(
    'List everything a box is blocked on: relay host-action approvals (git push, cp host<->box, ' +
      "gh PR writes, checkpoint) AND the agent's in-TUI prompts (plan approval, question, tool " +
      'permission). Each row carries an id to pass to `agent approve`.',
  )
  .argument('[box]', 'box ref (default: only box in this project)')
  .option('--json', 'emit the pending approvals as a JSON array')
  .option(
    '--wait <ms>',
    'block until at least one approval is pending (or this wall-clock cap elapses), then print',
  )
  .action(async (boxRef: string | undefined, opts: ApprovalsOpts) => {
    await withCleanStdout(async (out) => {
      try {
        const box = await resolveBoxOrExit(boxRef);
        // A box created against a control box parks its host-action approvals
        // THERE, not on this laptop's hub — ask the one it actually registered
        // with, or a blocked box reads as "nothing pending". Resolving the source
        // brings up the local hub when the box answers here (its `/api/v1` is what
        // this reads); a control-plane box's mailbox is the remote hub.
        const source = await resolveBoxPromptSource(box);
        if (!source) {
          log.error("Could not reach a hub to read this box's approvals.");
          process.exit(1);
        }
        const waitMs = opts.wait !== undefined ? parsePositiveInt(opts.wait, '--wait') : undefined;

        let gathered = await gatherApprovals(source, box);
        if (waitMs !== undefined && gathered.rows.length === 0) {
          const start = Date.now();
          while (gathered.rows.length === 0 && Date.now() - start < waitMs) {
            await sleep(Math.min(500, waitMs - (Date.now() - start)));
            gathered = await gatherApprovals(source, box);
          }
        }
        const rows = gathered.rows;
        const missing = missingHalves(gathered);
        const where = source.remote ? 'control box' : 'hub';

        if (opts.json === true) {
          // Array shape is a contract (orchestration reads it) — keep stdout pure
          // and put the degraded-read warning on stderr.
          if (missing.length > 0) {
            process.stderr.write(
              `warning: could not read ${missing.join(' or ')} from the ${where}; those rows may be missing\n`,
            );
          }
          out.emit(JSON.stringify(rows) + '\n');
          if (missing.length > 0) process.exitCode = 1;
          return;
        }
        if (missing.length > 0) {
          // Whatever the other half DID answer is still shown — but a half we
          // could not read must never render as "nothing pending".
          log.warn(
            `could not read ${missing.join(' or ')} from the ${where} — those rows are not shown.`,
          );
          process.exitCode = 1;
        }
        if (rows.length === 0) {
          // Don't claim "nothing pending" when we couldn't actually reach the
          // mailbox — an empty list is only meaningful if we got an answer.
          if (source.unauthenticatedPlane !== undefined) {
            log.warn(
              `this box's approvals live on ${source.unauthenticatedPlane}, but no hub API key is available here — ` +
                'run `agentbox hub login` (or set AGENTBOX_HUB_API_KEY) to see them.',
            );
            process.exitCode = 1;
            return;
          }
          if (missing.length === 0) {
            log.info(
              'nothing pending for this box (no host-action approvals, agent not parked on a prompt)',
            );
          }
          return;
        }
        for (const row of rows) {
          out.emit(approvalDisplay(row) + '\n');
        }
      } catch (err) {
        handleLifecycleError(err);
      }
    });
  });

interface ApproveOpts {
  deny?: boolean;
  cancel?: boolean;
  option?: string;
  inBox?: boolean;
}

const agentApproveCommand = new Command('approve')
  .description(
    'Answer a pending approval by id (see `agent approvals`). The id is a safety token: you answer ' +
      'the exact prompt you inspected, and if a different one has since taken its place the approve ' +
      "is refused. Works for both relay host-action approvals and the agent's in-TUI prompts " +
      '(plan / question / tool permission). Approves by default; --deny rejects.',
  )
  .argument('<id>', 'approval id from `agent approvals` (relay UUID or a tui:... id)')
  .option('--deny', 'reject instead of approving')
  .option('--cancel', 'relay approvals only: dismiss (treated as denied; marks it cancelled)')
  .option(
    '--in-box',
    "a link (open-link) approval: open it in the box's own desktop browser instead of on this machine",
  )
  .option(
    '--option <n|label>',
    'in-TUI question/permission: pick this 1-based option (or match its label) instead of the default',
  )
  .action(async (id: string, opts: ApproveOpts) => {
    await withCleanStdout(async () => {
      try {
        if (isTuiId(id)) {
          await approveInTui(id, opts);
          return;
        }
        await approveRelay(id, opts);
      } catch (err) {
        handleLifecycleError(err);
      }
    });
  });

/**
 * Answer a host-action prompt by its UUID (the #60 path) over the hub `/api/v1`.
 *
 * Unlike `approvals`, this takes only an id — no box to resolve a plane from.
 * Prompt ids are UUIDs, so trying both hubs is unambiguous: the local hub first
 * (the common case; auto-started so `/api/v1/approvals/:id/answer` is available),
 * then the configured control box, which is where a hub box's approvals actually
 * live. Without the fallback, answering a hub box's prompt from the CLI is
 * simply impossible.
 *
 * `--cancel` marks a dismissal distinctly from a plain deny in the audit trail;
 * it still resolves the parked action as not-approved.
 */
async function approveRelay(id: string, opts: ApproveOpts): Promise<void> {
  const cancelled = opts.cancel === true;
  const answer: 'y' | 'n' = opts.deny === true || cancelled ? 'n' : 'y';
  const label =
    answer === 'y' ? (opts.inBox === true ? 'opened in the box' : 'approved') : 'denied';
  const openIn = opts.inBox === true ? ('box' as const) : undefined;

  // Track whether we actually reached a hub: a `not_found` from a hub we DID
  // reach means the prompt is genuinely gone, but never reaching one (local hub
  // couldn't start, control box unreachable) is not evidence it's resolved —
  // claiming so would send the operator looking for the wrong problem.
  let reachedHub = false;

  // Local hub first (auto-started — a bare relay can't serve /api/v1). `not_found`
  // means the prompt isn't here; fall through to the configured control box.
  const localClient = await resolveHubApiClient(undefined, { preferLocal: true });
  if (localClient) {
    reachedHub = true;
    try {
      const opened = await localClient.answerApprovalOpeningLinks(id, answer, cancelled, openIn);
      log.success(opened ? `approval ${id}: opened ${opened}` : `approval ${id}: ${label}`);
      return;
    } catch (err) {
      if (!(err instanceof HubApiError && err.code === 'not_found')) throw err;
    }
  }

  const cfg = await loadEffectiveConfig(process.cwd()).catch(() => null);
  if (cfg && remoteHubConfigured(cfg.effective)) {
    const remoteClient = await resolveHubApiClient(undefined, { quiet: true });
    if (!remoteClient) {
      // A control box we can't ask is not evidence the prompt is gone.
      log.error(
        `not found on this host's hub, and the control box could not be asked (no API key).\n` +
          'Run `agentbox hub login` (or set AGENTBOX_HUB_API_KEY), or answer it with `agentbox hub approvals answer`.',
      );
      process.exit(1);
    }
    reachedHub = true;
    try {
      // Open a link HERE rather than on the control box, which has no human
      // (and no browser) — answering it with a plain `y` would drop it.
      const opened = await remoteClient.answerApprovalOpeningLinks(id, answer, cancelled, openIn);
      log.success(
        opened
          ? `approval ${id}: opened ${opened}`
          : `approval ${id}: ${label} (on the control box)`,
      );
      return;
    } catch (err) {
      if (err instanceof HubApiError && err.code === 'not_found') {
        log.info(`approval ${id} already resolved (or expired)`);
        return;
      }
      throw err;
    }
  }
  if (!reachedHub) {
    // The local hub couldn't be started/authenticated and no control box is
    // configured — we never asked anyone, so don't imply the prompt is gone.
    log.error(
      `could not reach a hub to answer approval ${id} (the local hub failed to start). Start it with \`agentbox hub\` and retry.`,
    );
    process.exit(1);
  }
  log.info(`approval ${id} already resolved (or expired)`);
}

/**
 * Answer an in-TUI prompt by its `tui:` id. Verifies the box is STILL parked on
 * the exact prompt the id was minted for (recompute the digest) before sending
 * any keystroke — so a prompt that changed since `approvals` was run is refused,
 * never mis-answered. Then sends the mapped keystrokes to the agent's tmux
 * session via the same helpers `agentbox drive` uses.
 */
async function approveInTui(id: string, opts: ApproveOpts): Promise<void> {
  const parsed = parseTuiId(id);
  if (!parsed) {
    log.error(`malformed in-TUI approval id: ${id}`);
    process.exit(2);
  }
  if (opts.cancel === true) {
    log.error('--cancel applies to relay approvals only; use --deny for in-TUI prompts');
    process.exit(2);
  }
  const box = await resolveBoxOrExit(parsed.boxId);
  // Through the hub that owns the box: the snapshot is written by whichever
  // relay the box reports to, so a control-box box has none on this laptop, and
  // reading the local file here made every such prompt fail the race guard below
  // as "it changed or was answered".
  //
  // Resolved by `resolveBoxPromptSource` — the SAME resolver `agent approvals`
  // used to mint this id. Two different answers to "which hub owns this box"
  // would race-check an id against a hub that never listed it, which is
  // indistinguishable from the prompt having changed.
  const source = await resolveBoxPromptSource(box);
  if (!source) {
    log.error("Could not reach a hub to read this box's agent state.");
    process.exit(1);
  }
  if (reportedUnauthenticatedPlane(source)) process.exit(1);
  let claude: AgentStatusEntry | null;
  try {
    claude = await readAgentWithRetry(source, box.id);
  } catch (err) {
    log.error(
      `could not read the agent snapshot for ${box.name} from ${describeHub(source)}: ` +
        (err instanceof Error ? err.message : String(err)),
    );
    process.exit(1);
  }
  // Race guard: the prompt must still be the one this id was minted for.
  const current = claude ? mintTuiId(box.id, claude) : null;
  if (!current || current.id !== id) {
    log.error(
      `approval ${id} is no longer the pending prompt for ${box.name} ` +
        `(it changed or was answered) — re-run \`agentbox agent approvals ${box.name}\``,
    );
    process.exit(1);
  }

  // Resolve a question's --option (numeric or label) against the live payload.
  let option: number | undefined;
  if (opts.option !== undefined) {
    if (parsed.kind === 'question' && claude) {
      const resolved = resolveQuestionOption(claude, opts.option);
      if (resolved === null) {
        const labels = (claude.question?.questions?.[0]?.options ?? []).map((o) => o.label);
        log.error(
          `--option '${opts.option}' did not match an option (have: ${labels.join(' | ')})`,
        );
        process.exit(2);
      }
      option = resolved;
    } else {
      const n = Number.parseInt(opts.option, 10);
      if (!Number.isFinite(n) || n < 1) {
        log.error(
          `--option must be a 1-based number for a ${parsed.kind} prompt (got: ${opts.option})`,
        );
        process.exit(2);
      }
      option = n;
    }
  }

  const provider = await providerForBox(box);
  const session = await resolveDriveSession(provider, box, undefined);
  const agent = agentKindForSession(session.name);
  const steps = answerKeystrokes(agent, parsed.kind, { option, deny: opts.deny });
  await runAnswerSteps(provider, box, session.name, steps);

  const verb =
    opts.deny === true
      ? 'denied'
      : option !== undefined
        ? `answered (option ${String(option)})`
        : 'approved';
  log.success(`${parsed.kind} prompt on ${box.name}: ${verb}`);
}

/** The agent whose default tmux session this is; claude for any other name. */
function agentKindForSession(session: string): AgentKind {
  return AGENT_SYNC_SPECS.find((s) => s.sessionName === session)?.id ?? 'claude';
}

async function runAnswerSteps(
  provider: Awaited<ReturnType<typeof providerForBox>>,
  box: BoxRecord,
  session: string,
  steps: AnswerStep[],
): Promise<void> {
  for (const step of steps) {
    if (step.type === 'literal') await sendLiteral(provider, box, session, step.value);
    else if (step.type === 'key') await sendKey(provider, box, session, step.value);
    else await sleep(step.ms);
  }
}

agentCommand.addCommand(agentStateCommand);
agentCommand.addCommand(agentWaitForCommand);
agentCommand.addCommand(agentGetPlanQuestionCommand);
agentCommand.addCommand(agentApprovalsCommand);
agentCommand.addCommand(agentApproveCommand);

/** A unified pending-approval row — a relay host-action prompt or an in-TUI block. */
type ApprovalRow =
  | {
      id: string;
      kind: 'host-action';
      command?: string;
      argv?: string[];
      cwd?: string;
      message: string;
      detail?: string;
      defaultAnswer?: 'y' | 'n';
    }
  | { id: string; kind: 'plan'; message: string; plan: string }
  | { id: string; kind: 'question'; message: string; options: string[] }
  | { id: string; kind: 'permission'; message: string; state: string };

export interface GatheredApprovals {
  rows: ApprovalRow[];
  /** Set when the relay mailbox couldn't be read; its rows are missing, not absent. */
  relayError?: string;
  /** Set when the agent snapshot couldn't be read; in-TUI rows are missing, not absent. */
  tuiError?: string;
}

/**
 * The box's agent snapshot as the OWNING hub holds it. `getAgentState` reads the
 * hub's own `status.json` for the box (falling back to its in-memory status
 * store), so for a local box this is exactly what reading the file here returned.
 *
 * `agent` names which agent to read. Without it, the box's most-active agent is
 * used — these commands used to read `claude` unconditionally, so on a codex or
 * opencode box they reported claude's permanent `unknown` no matter what the box
 * was actually doing.
 *
 * Falls back to the legacy `claude` body when the hub predates `agents`; a laptop
 * CLI is routinely a different build from the control box it points at.
 */
async function agentClaudeFrom(
  source: BoxPromptSource,
  boxId: string,
  agent?: string,
  timeoutMs?: number,
): Promise<AgentStatusEntry | null> {
  const res = await source.client.getAgentState(
    boxId,
    timeoutMs !== undefined ? { timeoutMs } : {},
  );
  const map = normalizeAgentStatus(res.agents ? { agents: res.agents } : { claude: res.claude });
  if (agent) return (map[agent] ?? null) as AgentStatusEntry | null;
  return (pickPrimaryAgent(map)?.entry ?? null) as AgentStatusEntry | null;
}

/**
 * What a partial read could not answer for, phrased for the user. Empty when
 * both halves succeeded — the ONLY case in which an empty row list is allowed to
 * be reported as "nothing pending".
 */
export function missingHalves(g: GatheredApprovals): string[] {
  const missing: string[] = [];
  if (g.relayError !== undefined) missing.push(`host-action approvals (${g.relayError})`);
  if (g.tuiError !== undefined) missing.push(`the agent's in-TUI prompts (${g.tuiError})`);
  return missing;
}

/**
 * Merge the hub's host-action approvals with the box's current in-TUI block (if
 * any). Both come from the hub that OWNS the box — for a local box a loopback
 * `/api/v1` call, for a hub box a WAN request to the control box.
 *
 * The in-TUI half used to read `~/.agentbox/boxes/<box>/status.json` directly.
 * That file is written by whichever relay the box reports to, so it never exists
 * for a control-box box and those rows silently vanished — a box parked on a plan
 * approval read as "agent not parked on a prompt". `getAgentState` returns the
 * hub's own copy of that snapshot (falling back to its in-memory status store),
 * which for a local box is exactly what the file read returned.
 *
 * Each half is allowed to fail on its own without taking the command down, and
 * reports separately: a partial answer must never render as "nothing pending".
 * `listApprovals` returns every box's pending approvals; filter to this box.
 */
export async function gatherApprovals(
  source: BoxPromptSource,
  box: BoxRecord,
): Promise<GatheredApprovals> {
  const rows: ApprovalRow[] = [];
  let relayError: string | undefined;
  let tuiError: string | undefined;

  try {
    const approvals = await source.client.listApprovals();
    for (const ev of approvals) {
      if (ev.boxId !== box.id) continue;
      rows.push({
        id: ev.id,
        kind: 'host-action',
        command: ev.command,
        argv: ev.argv,
        cwd: ev.cwd,
        message: ev.message,
        detail: ev.detail,
        defaultAnswer: ev.defaultAnswer,
      });
    }
  } catch (err) {
    relayError = err instanceof Error ? err.message : String(err);
  }

  let claude: AgentStatusEntry | null = null;
  try {
    claude = await agentClaudeFrom(source, box.id);
  } catch (err) {
    tuiError = err instanceof Error ? err.message : String(err);
  }
  const tui = claude ? mintTuiId(box.id, claude) : null;
  if (claude && tui) {
    if (tui.kind === 'plan') {
      rows.push({
        id: tui.id,
        kind: 'plan',
        message: 'Approve plan?',
        plan: claude.plan?.plan ?? '',
      });
    } else if (tui.kind === 'question') {
      const q = claude.question?.questions?.[0];
      rows.push({
        id: tui.id,
        kind: 'question',
        message: q?.question ?? 'Answer question?',
        options: (q?.options ?? []).map((o) => o.label),
      });
    } else {
      rows.push({
        id: tui.id,
        kind: 'permission',
        message: 'Tool-permission prompt (screen-driven; inspect with `agentbox drive snapshot`)',
        state: claude.state,
      });
    }
  }
  return { rows, relayError, tuiError };
}

function approvalDisplay(row: ApprovalRow): string {
  if (row.kind === 'host-action') {
    const cmd = row.command ?? row.message;
    const argv = row.argv?.length ? `  ${row.argv.join(' ')}` : '';
    const detail = row.detail ? `  (${row.detail})` : '';
    return `${row.id}  [host-action] ${cmd}${argv}${detail}`;
  }
  if (row.kind === 'plan') {
    return `${row.id}  [plan] ${firstLine(row.plan)}`;
  }
  if (row.kind === 'question') {
    return `${row.id}  [question] ${row.message}  {${row.options.join(' | ')}}`;
  }
  return `${row.id}  [permission] ${row.message}`;
}

function firstLine(s: string): string {
  const line = s.split('\n', 1)[0] ?? '';
  return line.length > 100 ? line.slice(0, 99) + '…' : line;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Sentinel: the hub read failed and was already reported (+ exit code set). */
const HUB_ERROR = Symbol('hub-error');
/** Sentinel: no hub AgentBox knows owns the box (distinct from a null snapshot). */
const HUB_NOT_FOUND = Symbol('hub-not-found');

/**
 * Read the box's Claude status snapshot from the hub that owns it, resolved by
 * `resolveBoxPromptSource` — the SAME resolver `approvals`/`approve` use, so all
 * five agent commands agree about ownership.
 *
 * It cannot be `withOwningHub` here: that answers who drives the box's COMPUTE,
 * and the snapshot lives where the box's relay is. The two differ for a
 * remote-docker box created inline next to a control box (its relay is the plane,
 * its engine is dialed from here), and the retry on `not_found` cannot save a
 * wrong guess — a hub that merely knows the record answers `{claude: null}`, a
 * 200, for a box that is parked on a prompt.
 *
 * Returns:
 *   - the snapshot, or null when the box is known but has no snapshot yet,
 *   - {@link HUB_NOT_FOUND} when its hub does not know the box (a missing box is
 *     NOT the same as a null snapshot — conflating them would hide an unreachable
 *     box behind a misleading "no snapshot yet, exit 0"),
 *   - {@link HUB_ERROR} when the hub call itself failed (already reported).
 */
async function fetchAgentClaude(
  box: BoxRecord,
  agent?: string,
): Promise<AgentStatusEntry | null | typeof HUB_ERROR | typeof HUB_NOT_FOUND> {
  const source = await resolveBoxPromptSource(box);
  if (!source) {
    log.error("Could not reach a hub to read this box's agent state.");
    process.exitCode = 1;
    return HUB_ERROR;
  }
  if (reportedUnauthenticatedPlane(source)) return HUB_ERROR;
  try {
    return await readAgentWithRetry(source, box.id, agent);
  } catch (err) {
    if (err instanceof HubApiError && err.code === 'not_found') return HUB_NOT_FOUND;
    log.error(
      `could not read the agent snapshot for ${box.name} from ${describeHub(source)}: ` +
        (err instanceof Error ? err.message : String(err)),
    );
    // A hub that never answered is its own outcome (7), distinct from a hub
    // that answered with bad news — the retries above already rode out a blip.
    const kind = classifyHubFailure(err);
    process.exitCode =
      kind === 'transient' ? EXIT_HUB_UNREACHABLE : kind === 'unauthorized' ? 3 : 1;
    return HUB_ERROR;
  }
}

/**
 * One agent-state read, retried through a transient failure.
 *
 * For the ONE-SHOT readers only (`state`, `get-plan-question`, and `approve`'s
 * race guard): a script polling `agentbox agent state` in a loop used to flake
 * on any `hub restart`, because a single `fetch failed` was reported as the
 * answer. Deliberately NOT pushed down into `agentClaudeFrom`, which is also the
 * inner read of `gatherApprovals` — retrying there would slow `approvals --wait`'s
 * own poll loop, which already retries by construction.
 */
async function readAgentWithRetry(
  source: BoxPromptSource,
  boxId: string,
  agent?: string,
): Promise<AgentStatusEntry | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await agentClaudeFrom(source, boxId, agent, READ_TIMEOUT_MS);
    } catch (err) {
      const delay = ONE_SHOT_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || classifyHubFailure(err) !== 'transient') throw err;
      await sleep(delay);
    }
  }
}

/** "the control box" / "the hub", for messages that name where a read went. */
function describeHub(source: BoxPromptSource): string {
  return source.remote ? 'the control box' : 'the hub';
}

/**
 * True (having reported it) when the box's plane is one we can name but cannot
 * authenticate to. {@link resolveBoxPromptSource} then falls back to the LOCAL
 * hub, which answers `{claude: null}` for a box it does not hold — and passing
 * that off as "no snapshot yet", or as "the prompt changed", states an answer
 * about a hub we never actually asked. `approvals` already refuses to; every
 * snapshot reader has to as well.
 */
function reportedUnauthenticatedPlane(source: BoxPromptSource): boolean {
  if (source.unauthenticatedPlane === undefined) return false;
  log.error(
    `this box's agent state lives on ${source.unauthenticatedPlane}, but no hub API key is ` +
      'available here — run `agentbox hub login` (or set AGENTBOX_HUB_API_KEY) to read it.',
  );
  process.exitCode = 1;
  return true;
}

/**
 * Report a box no hub owns, for the snapshot readers (`state` /
 * `get-plan-question`) — exit 2, matching `wait-for`. Distinct from a null
 * snapshot: the box is genuinely unknown, not merely un-reported-on yet.
 */
function reportAgentBoxNotFound(out: MachineOutput, box: BoxRecord, asJson: boolean): void {
  if (asJson) {
    out.emit(JSON.stringify(null) + '\n');
  } else {
    log.error(`box ${box.name} was not found on the hub that owns it.`);
  }
  // exitCode, not exit(): `process.exit` truncates a pending pipe write, which
  // for a `--json` caller means losing the payload we just emitted.
  process.exitCode = 2;
}

/**
 * The matched state on stdout. A multi-box wait prefixes the box name (and, in
 * JSON, envelopes the entry) because the caller raced several boxes and has to
 * know which one woke; a single-box wait prints exactly what it always has.
 */
function emitMatch(
  out: MachineOutput,
  target: WaitTarget<BoxRecord>,
  claude: AgentStatusEntry,
  asJson: boolean,
  multi: boolean,
): void {
  const state = derivedAgentState(claude);
  if (asJson) {
    out.emit(
      JSON.stringify(
        multi ? { box: { id: target.box.id, name: target.name }, state, agent: claude } : claude,
      ) + '\n',
    );
    return;
  }
  out.emit((multi ? `${target.name}\t${state}` : state) + '\n');
}

function statusDisplay(claude: AgentStatusEntry): string {
  return derivedAgentState(claude);
}

function parsePositiveInt(raw: string, label: string): number {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0 || String(n) !== raw.trim()) {
    throw new Error(`${label} must be a positive integer (got: ${raw})`);
  }
  return n;
}
