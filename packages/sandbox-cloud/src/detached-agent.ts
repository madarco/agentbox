/**
 * Start an agent's tmux session inside a cloud sandbox WITHOUT attaching — the
 * "detached" provider `buildAttach` mode — then verify it stayed up. Shared by:
 *   - the CLI's background `-i` queue worker + new-tab pre-start
 *     (`apps/cli/.../_cloud-attach.ts` `cloudAgentStartDetached`), and
 *   - the deployed control box's create worker (`apps/hub/lib/hub-worker.ts`),
 *     which runs an `-i` job entirely on the VPS.
 *
 * It stands only on the `Provider` interface (`buildAttach({detached:true})` +
 * `exec`) so it lives here in `@agentbox/sandbox-cloud` — importable by the hub,
 * which cannot import `apps/cli`. The apps/cli entry point keeps a thin wrapper
 * that resolves the provider from the box + handles the resume-fallback.
 */
import { spawn } from 'node:child_process';
import { agentLaunchFlags, agentLaunchPrelude } from '@agentbox/core';
import type { AgentSettings, BoxRecord, BoxRuntimeState, Provider } from '@agentbox/core';
import { agentSettingsFor } from '@agentbox/config';
import {
  agentTuiEnv,
  allAgentLlmHosts,
  assertUnattendedStartReady,
  findAgentSpec,
  isRuntimeAgent,
  llmProxyLaunchPreamble,
  resolveAgentSpec,
  runModelAuthIngest,
} from '@agentbox/sandbox-core';
import { seedDeclaredFilesForLaunch } from './sync/agent-seed.js';
import { CLOUD_AGENT_ENV_FILE } from './agent-env-file.js';

/**
 * `AgentSyncSpec.launchFlags` for an agent binary, or none. Guarded on
 * `isRuntimeAgent`: the binary here is an open string and an unknown one must
 * launch bare, not throw.
 */
function launchFlagsFor(binary: string): readonly string[] {
  if (!isRuntimeAgent(binary)) return [];
  // Declared flags plus a `flag` skills injection (pi's `--skill <library>`).
  return agentLaunchFlags(resolveAgentSpec(binary));
}

/** Printed in the pane the instant the session command starts, so a freshly
 * attached pane is never blank during the agent's cold-start (node cold-start +
 * a large seed prompt + TUI init can take seconds). Plain ASCII on purpose — it
 * threads through several shell-quoting layers. */
/**
 * Quote a value for the single-quoted `bash -lc '…'` body. The body is already
 * inside single quotes, so an embedded quote has to close, escape, and reopen.
 * Values here are ours (`0`/`1` flags), but this keeps a future one safe.
 */
function shQuote(v: string): string {
  return `"${v.replace(/(["$`\\])/g, '\\$1')}"`;
}

function agentStartBanner(binary: string): string {
  return `printf "  agentbox: starting ${binary} (first paint may take a few seconds)...\\r\\n"; `;
}

/**
 * Render the inner shell command tmux runs inside the cloud sandbox. Exported so
 * unit tests can exercise the base64 round-trip without spinning up SSH, and so
 * the interactive attach path shares the exact launcher.
 *
 * Both paths run `agentStartBanner` first. The body is single-quoted (`bash -lc
 * '…'`); `exec <binary>` replaces the shell so the agent keeps PID 2 (Ctrl-c in
 * the agent tears the session down cleanly).
 */
export function buildCloudAttachInnerCommand(
  binary: string,
  extraArgs?: string[],
  env?: Record<string, string>,
  /**
   * Shell run before the agent (the LLM split proxy, `llmProxyLaunchPreamble`).
   * Must carry no single quote: it lands inside the `bash -lc '…'` body.
   */
  preamble = '',
): string {
  if (preamble.includes("'")) throw new Error('launch preamble must not contain a single quote');
  // Flags the agent needs to load what its `seeds` placed (codex will not read
  // `hooks.json` without them). PREPENDED, because codex's `resume` is a
  // subcommand and global flags must precede it — the same order the docker
  // launcher uses. This was missing entirely: cloud boxes ran the bare binary,
  // so the hooks they were (also not) given could not have loaded anyway.
  // Exported on the command itself, not left to /etc/agentbox/box.env. box.env
  // only reaches processes that go through a login shell, and while THIS
  // launcher does (`bash -lc`), the docker path's agent session does not — so
  // the renderer pin lives on the launch command on both paths rather than
  // being carried one way here and another way there. One mechanism, one place
  // to look when it misbehaves.
  //
  // The agent's run-env (`boxRunEnv`: OPENCODE_CONFIG_DIR, XDG_STATE_HOME, ...)
  // goes here too, under the TUI env. A VPS box (hetzner, digitalocean) has no
  // sandbox-wide env to carry it: cloud-init user_data is readable from the
  // metadata service, so only AGENTBOX_* identity keys ride it.
  const runEnv = isRuntimeAgent(binary) ? resolveAgentSpec(binary).boxRunEnv : {};
  const exports = Object.entries({ ...runEnv, ...(env ?? {}) })
    .map(([k, v]) => `export ${k}=${shQuote(v)}; `)
    .join('');
  // Secrets (forwarded keys, a named account's token) never go on this command
  // line, which any process in the box can read. They wait in a 0600 file the
  // host rewrites on every create and wake (`writeCloudAgentEnvFile`), sourced
  // before the exports above so those still win.
  const agentEnv = `if [ -r ${CLOUD_AGENT_ENV_FILE} ]; then set -a; . ${CLOUD_AGENT_ENV_FILE}; set +a; fi; `;
  // `binary` is the agent's id (or alias) everywhere else on this path, since the
  // lookups that key on it are by id; the executable is the registry's
  // (`antigravity` runs `agy`).
  const exe = isRuntimeAgent(binary) ? resolveAgentSpec(binary).binary : binary;
  const launchFlags = launchFlagsFor(binary);
  // Creates the dir a `flag` skills injection names (pi warns on a missing one).
  const prelude = isRuntimeAgent(binary) ? agentLaunchPrelude(resolveAgentSpec(binary)) : '';
  const args = [...launchFlags, ...(extraArgs ?? [])];
  if (args.length === 0) {
    return `bash -lc '${agentStartBanner(binary)}${preamble}${agentEnv}${exports}${prelude}exec ${exe}'`;
  }
  // Encode EACH arg to its own base64 token, newline-join the tokens, then
  // base64 that whole list once more into a single opaque `blob`. The launcher
  // decodes `blob` back to the newline-separated tokens, reads them one per
  // line, and base64-decodes each into its own argv element before
  // `exec <binary> "${A[@]}"`.
  //
  // Two layers, not one, on purpose: joining args with a single `\n` and
  // splitting with `mapfile -t` conflates "argv separator" with "a newline
  // INSIDE an arg". A multi-paragraph seed prompt (the `-i` common case) was
  // shredded into one positional per line. Here the inner newlines live INSIDE a
  // token's base64 payload (alphabet `[A-Za-z0-9+/=]` — no newlines), so they
  // never act as a separator; only the outer per-token newlines split the argv.
  const blob = Buffer.from(
    args.map((a) => Buffer.from(a, 'utf8').toString('base64')).join('\n'),
    'utf8',
  ).toString('base64');
  // The decode feeds the read loop via a **here-string**, NOT process
  // substitution (`< <(…)`): the Vercel Sandbox (AL2023) has no `/dev/fd`. And
  // the `bash -lc` body MUST be single-quoted — a double-quoted `"${A[@]}"`
  // expands eagerly under the outer `/bin/sh -c` before the loop runs, dropping
  // the seed prompt. Single quotes are inert to sh; bash runs `${A[@]}`/`$(…)`.
  return `bash -lc '${agentStartBanner(binary)}${preamble}${agentEnv}${exports}${prelude}A=(); while IFS= read -r t; do A+=("$(printf %s "$t" | base64 -d)"); done <<< "$(echo ${blob} | base64 -d)"; exec ${exe} "\${A[@]}"'`;
}

/**
 * Create + configure the agent's tmux session running `command` without
 * attaching (the `detached` buildAttach mode). Returns the session-create
 * command's exit code + stderr so callers can fail when the session was never
 * created.
 */
export async function startDetachedSession(
  provider: Provider,
  box: BoxRecord,
  sessionName: string,
  command: string,
): Promise<{ exitCode: number; stderr: string }> {
  if (!provider.buildAttach) {
    throw new Error(`provider '${provider.name}' does not support detached sessions`);
  }
  const spec = await provider.buildAttach(box, 'agent', {
    sessionName,
    command,
    detached: true,
  });
  try {
    return await runDetached(spec.argv, spec.env);
  } finally {
    if (spec.cleanup) await spec.cleanup();
  }
}

/**
 * Markers an agent prints to its TUI when its in-box credentials are rejected.
 * The seeded cloud login can be stale (it expires independently — `agentbox
 * <agent> login` refreshes it), in which case the agent launches, draws, then
 * sits on an auth error doing no work. Scraping the pane turns that otherwise
 * silent dead-end into an actionable failure.
 */
const AGENT_AUTH_FAILURE =
  /Please run \/login|Invalid authentication credentials|API Error: 401|Invalid API key|\bUnauthorized\b/i;

/**
 * The agent's own "log in again" lines: specific enough to outrank ctl's
 * first-turn error. Claude's, opencode's failed token renewal, and codex's
 * sign-in screen (codex opens it, instead of erroring, on a dead login).
 */
const AGENT_LOGIN_EXPIRED =
  /Please run \/login|Login expired|Invalid authentication credentials|Token refresh failed|Sign in with ChatGPT/i;

/** The agent's login was refused at launch; `account` is the one the box runs it on. */
export class AgentAuthError extends Error {
  constructor(
    message: string,
    readonly agent: string,
    readonly account: string,
  ) {
    super(message);
    this.name = 'AgentAuthError';
  }
}

function authFailure(binary: string, boxName: string, account = 'default'): AgentAuthError {
  return new AgentAuthError(
    `box ${binary} credentials were rejected: the agent launched but the login of its ${binary} account '${account}' is expired or refused, so no work will run. ` +
      `Sign that login in again with \`agentbox credentials renew ${binary} ${account}\`, ` +
      `or move the box to another account with \`agentbox credentials switch ${boxName} ${binary} <account>\`.`,
    binary,
    account,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * After a detached pre-start, confirm the agent's tmux session came up and
 * stayed up. `tmux new-session -d` creates the session synchronously, so a
 * session that's already gone — or vanishes within the settle window — means the
 * agent process exited immediately at launch. We also scrape the pane for
 * credential-rejection markers (the most common cause of an alive-but-idle
 * session). Throws an actionable error so the caller surfaces it (queue worker /
 * hub worker → failed job) instead of masking it.
 */
export async function verifyDetachedSession(
  provider: Provider,
  box: BoxRecord,
  sessionName: string,
  binary: string,
  opts: VerifySessionOpts = {},
): Promise<void> {
  const account = opts.account ?? box.accounts?.[binary];
  await verifyAgentSessionStaysUp(
    (argv) => provider.exec(box, argv, { user: 'vscode' }),
    box.name,
    sessionName,
    binary,
    account ? { ...opts, account } : opts,
  );
}

const STATUS_MARKER = '__AGENTBOX_CTL_STATUS__';

/**
 * True when `agentbox-ctl status --json` shows the agent in `error`, reported
 * at or after `sinceMs` (the box clock) (an older error from a previous session is not this
 * launch's). opencode is the case this exists for: a model it does not support
 * fails the first turn with `session.error`, the session stays up, and the job
 * used to report done.
 */
export function reportedError(
  statusJson: string,
  agent: string | readonly string[],
  sinceMs: number,
): boolean {
  try {
    const v = JSON.parse(statusJson) as {
      agents?: Record<string, { state?: unknown; updatedAt?: unknown }>;
    };
    // Status is keyed by agent id; the caller knows the binary and the session
    // name, which are the id for every built-in.
    return (typeof agent === 'string' ? [agent] : agent).some((id) => {
      const a = v.agents?.[id];
      if (!a || a.state !== 'error') return false;
      const at = typeof a.updatedAt === 'string' ? Date.parse(a.updatedAt) : NaN;
      return Number.isFinite(at) && at >= sinceMs;
    });
  } catch {
    return false;
  }
}

/** Runs argv in the box as the box user; only `exitCode` and `stdout` are read. */
export type SessionProbeExec = (argv: string[]) => Promise<{ exitCode: number; stdout: string }>;

/**
 * The provider-agnostic body of {@link verifyDetachedSession}, over a bare exec
 * so the docker path (which drives `docker exec` directly, not a `Provider`)
 * runs the same check.
 */
export interface VerifySessionOpts {
  windowMs?: number;
  pollMs?: number;
  /**
   * What the agent was launched with (its seed prompt). The pane echoes it, so
   * when it contains an auth-failure marker itself the scan can't tell the
   * user's words from the agent's error and is skipped; the stay-up check still
   * runs.
   */
  seedText?: string;
  /**
   * Scan the pane for auth-failure markers (default true). Off where the login
   * was already checked before create (docker): the scan also matches the
   * agent's own output (`throw new Unauthorized()`), so it can only add false
   * failures there.
   */
  scanAuth?: boolean;
  /** The named account the box runs the agent on, for the refusal's hint. */
  account?: string;
}

export async function verifyAgentSessionStaysUp(
  exec: SessionProbeExec,
  boxName: string,
  sessionName: string,
  binary: string,
  opts: VerifySessionOpts = {},
): Promise<void> {
  const scanAuth = opts.scanAuth !== false && !AGENT_AUTH_FAILURE.test(opts.seedText ?? '');
  // Naming the login on a turn that already failed adds no false failure, so
  // this runs where the broad scan is off (docker) too.
  const nameLogin = !AGENT_LOGIN_EXPIRED.test(opts.seedText ?? '');
  const windowMs = opts.windowMs ?? 10_000;
  const pollMs = opts.pollMs ?? 2_000;
  const q = tmuxTarget(sessionName);
  // One round-trip per tick: bail (exit 7) if the session is gone, else echo the
  // pane so we can sniff for an auth dead-end, then what the agent last reported
  // to ctl (an older ctl prints no `agents`, and the check is skipped). BSD `date` (a macOS box)
  // has no `%N` and prints it literally, so there the clock falls back to whole seconds. The `(pattern)`
  // form matters: bash 3.2 (macOS /bin/sh) misparses a bare `pattern)` inside `$(...)`.
  const probe = `tmux has-session -t ${q} 2>/dev/null || exit 7; tmux capture-pane -p -t ${q} 2>/dev/null; printf '\\n%s %s\\n' '${STATUS_MARKER}' "$(t=$(date +%s%3N); case $t in (*N) echo "$(date +%s)000" ;; (*) echo "$t" ;; esac)"; agentbox-ctl status --json 2>/dev/null || true`;
  const deadline = Date.now() + windowMs;
  // On the BOX's clock (the probe prints it), since ctl stamps `updatedAt` with
  // that clock and a resumed microVM's can be well off the host's. The first
  // probe runs moments after the launch; the margin covers a first turn that
  // failed before it, and is short against an error left by an earlier session.
  let errorsSince: number | null = null;
  for (;;) {
    let pane = '';
    try {
      const r = await exec(['bash', '-lc', probe]);
      if (r.exitCode === 7) {
        throw new Error(
          `agent '${binary}' exited immediately after launch in box ${boxName} — the session did not stay up. ` +
            `Attach to inspect: agentbox ${binary} attach ${boxName}`,
        );
      }
      const cut = r.stdout.lastIndexOf(STATUS_MARKER);
      pane = cut === -1 ? r.stdout : r.stdout.slice(0, cut);
      const status = cut === -1 ? '' : r.stdout.slice(cut + STATUS_MARKER.length);
      const nl = status.indexOf('\n');
      const boxNow = Number(status.slice(0, nl === -1 ? undefined : nl).trim());
      if (errorsSince === null && Number.isFinite(boxNow) && boxNow > 0) {
        errorsSince = boxNow - 10_000;
      }
      // An expired or rejected login also reports a first-turn error; name it,
      // since the generic message sends the user looking at the model.
      if (scanAuth && AGENT_LOGIN_EXPIRED.test(pane)) {
        throw authFailure(binary, boxName, opts.account);
      }
      if (
        errorsSince !== null &&
        reportedError(status.slice(nl + 1), [binary, sessionName], errorsSince)
      ) {
        if (nameLogin && AGENT_LOGIN_EXPIRED.test(pane)) {
          throw authFailure(binary, boxName, opts.account);
        }
        throw new Error(
          `agent '${binary}' reported an error on its first turn in box ${boxName} (an unsupported model, a rejected request). ` +
            `Attach to see it: agentbox ${binary} attach ${boxName}`,
        );
      }
    } catch (err) {
      // Re-throw our own diagnosis; a transport-level probe error is NOT proof
      // of death (don't false-fail on a flaky exec) — keep polling.
      if (err instanceof Error && err.message.startsWith(`agent '${binary}'`)) throw err;
      if (err instanceof AgentAuthError) throw err;
    }
    if (scanAuth && AGENT_AUTH_FAILURE.test(pane)) throw authFailure(binary, boxName, opts.account);
    if (Date.now() >= deadline) break;
    await sleep(pollMs);
  }
}

/**
 * Run an attach-style argv non-interactively to completion (the `detached`
 * session pre-start). The remote command only creates + configures the tmux
 * session and exits; stdout is dropped, stderr + exit code captured. Resolves on
 * exit regardless of code (never rejects).
 */
function runDetached(
  argv: string[],
  env?: Record<string, string>,
): Promise<{ exitCode: number; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: env ? { ...process.env, ...env } : process.env,
    });
    let stderr = '';
    child.stderr?.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });
    child.on('error', (err) =>
      resolve({ exitCode: 1, stderr: stderr + String(err.message ?? err) }),
    );
    // `close`, NOT `exit`: `exit` fires the moment the process dies, while the
    // piped stderr may still be buffered — a fast failure (ssh giving up in
    // under a second) then reports an EMPTY stderr and the caller throws a bare
    // exit code with no cause. `close` waits for the stdio streams to drain.
    child.on('close', (code) => resolve({ exitCode: code ?? 0, stderr }));
  });
}

export interface StartDetachedCloudAgentArgs {
  /** The box's provider (already resolved — the hub worker holds it directly). */
  provider: Provider;
  box: BoxRecord;
  /** In-sandbox binary (`claude`/`codex`/`opencode`). */
  binary: string;
  /** tmux session name (usually the binary name). */
  sessionName: string;
  /**
   * The box's state, and bringing it up, where the caller cannot ask the
   * provider itself (a PC with no credential for it asks the hub). Default:
   * `provider.probeState` / `provider.start`.
   */
  probeState?: (box: BoxRecord) => Promise<BoxRuntimeState>;
  start?: (box: BoxRecord) => Promise<BoxRecord>;
  /** Seed prompt (already shaped into args) + any post-`--` user args. */
  extraArgs?: string[];
  /**
   * With NO `extraArgs`, resolve the args to resume the box's recorded session
   * instead of launching fresh. Runs AFTER the box is confirmed running (it
   * execs in the box), so the caller doesn't have to start the box first. The
   * background `-i` path never passes this — it always seeds a prompt.
   */
  resolveResumeArgs?: (box: BoxRecord) => Promise<string[] | null>;
  /** Settle-window tuning for the post-start session verification (test hook). */
  verify?: { windowMs?: number; pollMs?: number };
  /** Retry tuning for the session pre-start itself (test hook). */
  startRetry?: { attempts?: number; backoffMs?: number };
}

/**
 * ssh's exit code for its OWN failures (connection dropped, host key, an auth
 * token the gateway refuses) — the remote command never ran. Daytona's SSH
 * gateway takes the ephemeral token as the *username* and simply hangs up on one
 * it does not recognise, which is exactly what a token minted a second after
 * sandbox create can look like: `Connection closed by remote host` → 255. The
 * box is then fully healthy with no agent in it, so it is worth retrying: each
 * attempt goes through `buildAttach` → `attachArgv` again and therefore mints a
 * FRESH token.
 */
const SSH_TRANSPORT_EXIT = 255;
const DEFAULT_START_ATTEMPTS = 3;
const DEFAULT_START_BACKOFF_MS = 2_000;

/** Single-quote a session name for the remote `bash -lc` probe. */
function tmuxTarget(sessionName: string): string {
  return `'${sessionName.replace(/'/g, `'\\''`)}'`;
}

/**
 * Did the session get created after all? A transport failure usually means the
 * command never ran, but a mid-flight disconnect can drop the connection *after*
 * tmux created the session — and a blind retry would then fail forever on tmux's
 * duplicate-session error. Checked over `exec` (the SDK path), which is
 * independent of the ssh transport that just failed.
 */
async function tmuxSessionExists(
  provider: Provider,
  box: BoxRecord,
  sessionName: string,
): Promise<boolean> {
  try {
    const r = await provider.exec(
      box,
      ['bash', '-lc', `tmux has-session -t ${tmuxTarget(sessionName)} 2>/dev/null`],
      { user: 'vscode' },
    );
    return r.exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Provision-time detached start: ensure the box is running, pre-start the agent
 * tmux session seeded with `extraArgs`, and verify it stayed up (+ isn't sitting
 * on an auth error). Provider-parameterized so the hub worker can call it against
 * the `Provider` it already holds. Returns the possibly-started box record.
 */
/**
 * The agent's declared settings for a box's project. `agentSettingsFor` already
 * degrades to the declared defaults when the config can't be read (a moved
 * workspace, the hub worker's ephemeral checkout) — a renderer preference must
 * never fail a session start.
 */
async function resolveBoxAgentSettings(box: BoxRecord, agent: string): Promise<AgentSettings> {
  return agentSettingsFor(agent, box.workspacePath);
}

export async function startDetachedCloudAgent(
  args: StartDetachedCloudAgentArgs,
): Promise<BoxRecord> {
  const { provider, binary, sessionName } = args;
  let box = args.box;
  const state = await (args.probeState ?? ((b) => provider.probeState(b)))(box);
  if (state === 'missing') {
    throw new Error(`cloud sandbox for ${box.name} is missing; was it destroyed?`);
  }
  if (state !== 'running') {
    box = await (args.start ?? ((b) => provider.start(b)))(box);
  }
  // AFTER the box is running: a seed exec against a paused sandbox fails, and
  // best-effort means that failure is silent. Seeded here rather than at the
  // callers so every consumer of this primitive — the CLI's detached start and
  // the control box's create worker — gets it in the right order.
  await seedDeclaredFilesForLaunch(provider, box, binary);
  // Same seam, same reason as the docker path: after the binary exists, before
  // the session starts. Hash-gated, so a warm start is a no-op unless the
  // credential fan-out has pushed a refreshed login since the last one.
  if ((box.borrowedCredentials ?? []).length > 0 && isRuntimeAgent(binary)) {
    await runModelAuthIngest(
      resolveAgentSpec(binary),
      async (argv) => {
        const r = await provider.exec(box, argv, { user: 'vscode' });
        return { exitCode: r.exitCode ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
      },
      {},
    );
  }
  // Nobody is attached to answer a screen the agent would wait on (agy's
  // first-run terms), so fail here rather than report a started session.
  if (isRuntimeAgent(binary)) {
    await assertUnattendedStartReady(resolveAgentSpec(binary), box.name, async (script) => {
      const r = await provider.exec(box, ['sh', '-c', script], { user: 'vscode' });
      return r.exitCode ?? 1;
    });
  }
  let extraArgs = args.extraArgs;
  if ((!extraArgs || extraArgs.length === 0) && args.resolveResumeArgs) {
    const resume = await args.resolveResumeArgs(box);
    if (resume) extraArgs = resume;
  }
  // Which agents have a renderer to pin is registry data (`AgentSyncSpec.tuiEnv`);
  // one with none gets an empty env here.
  const command = buildCloudAttachInnerCommand(
    binary,
    extraArgs,
    agentTuiEnv(binary, await resolveBoxAgentSettings(box, binary)),
    boxLlmProxyPreamble(box, binary),
  );
  const attempts = Math.max(1, args.startRetry?.attempts ?? DEFAULT_START_ATTEMPTS);
  const backoffMs = args.startRetry?.backoffMs ?? DEFAULT_START_BACKOFF_MS;
  for (let attempt = 1; ; attempt++) {
    const { exitCode, stderr } = await startDetachedSession(provider, box, sessionName, command);
    if (exitCode === 0) break;
    if (await tmuxSessionExists(provider, box, sessionName)) break;
    if (exitCode === SSH_TRANSPORT_EXIT && attempt < attempts) {
      await sleep(backoffMs * attempt);
      continue;
    }
    const detail = stderr.trim().slice(0, 500);
    throw new Error(
      `failed to start the ${binary} session in box ${box.name} (exit ${String(exitCode)}` +
        (attempt > 1 ? `, ${String(attempt)} attempts` : '') +
        ')' +
        (detail
          ? `: ${detail}`
          : exitCode === SSH_TRANSPORT_EXIT
            ? ': the ssh transport failed before the command ran (connection closed or the attach token was rejected)'
            : ''),
    );
  }
  await verifyDetachedSession(provider, box, sessionName, binary, {
    ...args.verify,
    seedText: (args.extraArgs ?? []).join(' '),
  });
  return box;
}

/**
 * The LLM split-proxy preamble for `binary` in `box` (llm-accounts Phase 7):
 * '' unless the box was created with `llm.proxy: forward` and the agent
 * declares model hosts.
 */
export function boxLlmProxyPreamble(box: BoxRecord, binary: string): string {
  if (!box.llmProxy || !findAgentSpec(binary)?.llmHosts?.length) return '';
  // Every agent's hosts, not this one's: one split proxy serves the whole box,
  // so a second agent finds it already running with the same config.
  return llmProxyLaunchPreamble(box.llmProxy, allAgentLlmHosts());
}
