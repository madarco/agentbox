/**
 * `CloudBoxPoller` — host-resident loop that drains a cloud box's in-sandbox
 * relay over its Daytona preview URL. One poller per cloud box, owned by the
 * host relay process (so status / autopause behave the same whether or not a
 * CLI is attached, matching the Docker model).
 *
 * v0 responsibility: pull `/bridge/poll`, forward events + status into the
 * host relay's stores. Executing drained `HostAction`s (real `git push` on
 * the host, with `askPrompt` gating) and posting results back is the next
 * layer, tracked alongside Phase 4's host-RPC execution.
 */

import { request as httpRequest, type ClientRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { usesLane } from './action-lane.js';
import type { CloudActionRunHooks } from './host-actions.js';
import type {
  BridgeActionResultBody,
  BridgePollResponse,
  HostAction,
  HostActionResult,
  RelayEvent,
} from './types.js';
import { BRIDGE_TOKEN_HEADER } from './types.js';

export interface CloudBoxPollerDeps {
  boxId: string;
  /** Preview URL of the in-sandbox relay's `/bridge/*` surface. */
  previewUrl: string;
  /** Bearer for `/bridge/*` auth (Daytona's `x-daytona-preview-token` is added separately when known). */
  bridgeToken: string;
  /** Optional Daytona preview token header for the proxy layer. */
  previewToken?: string;
  /** Fired for each batch of new events drained from the box. */
  onEvents?: (events: RelayEvent[]) => void;
  /** Fired when a new box-status snapshot is observed. */
  onStatus?: (status: unknown) => void;
  /**
   * Fired for each parked host action the box wants the host to execute.
   * The `respond` callback POSTs back to `/bridge/action-result` and
   * unblocks the in-box `/rpc` caller — the handler MUST call it (with a
   * non-zero exitCode and stderr message even when the host can't execute
   * the action) so the box never hangs.
   */
  onAction?: (
    action: HostAction,
    respond: (result: HostActionResult) => Promise<void>,
    run: CloudActionRunHooks,
  ) => Promise<void> | void;
  /**
   * Optional: called when the poller observes a connection-level failure
   * (ECONNREFUSED, ENOTFOUND, etc.) on `previewUrl`, or a 401/403 from the
   * preview proxy. Should re-establish whatever underlying transport powers
   * the URL (e.g. reopen an SSH ControlMaster + re-mint its `-L` forward) or
   * re-mint its credential, and return the (possibly new) URL — with a new
   * preview token when it has one — the poller should use from here on.
   * Return `null`/`undefined` to keep the current URL.
   *
   * Use cases: Hetzner's preview URLs are SSH `-L` forwards. If the
   * ControlMaster dies (host sleep/wake, network blip), the local port
   * stops listening — without this callback the poller would back off
   * forever against a dead `127.0.0.1:<localPort>`. Daytona's URL is stable,
   * but its preview token expires an hour after minting and changes on
   * resume, so a refused poll re-mints it here.
   */
  recoverPreviewUrl?: () => Promise<string | { url: string; token?: string } | null | undefined>;
  logger?: (line: string) => void;
}

const BACKOFF_BASE_MS = 1500;
const BACKOFF_MAX_MS = 30_000;
/**
 * Default request timeout. Daytona's CloudFront edge sits in front of the
 * in-sandbox relay and 504s once its idle window expires (~25-30s in
 * practice). Keep the default a hair below that so the poller's timer
 * fires before CloudFront's does, then short-cycle aggressively when we
 * actually see a 504 — see {@link FAST_REQUEST_TIMEOUT_MS}.
 */
const REQUEST_TIMEOUT_MS = 25_000;
/**
 * Faster timeout used after a recent 504 response. Cuts the request short
 * enough that we round-trip multiple times in the same window where the
 * edge proxy would otherwise wedge — recovers throughput quickly when the
 * box is healthy but the edge is flaky.
 */
const FAST_REQUEST_TIMEOUT_MS = 8_000;
/**
 * Number of consecutive non-504 polls before reverting from the fast
 * timeout back to the default. Decays naturally; no separate timer.
 */
const FAST_MODE_DECAY_POLLS = 5;
const STOPPED_TICK_MS = 250;
/** Least time between two preview-token re-mints within one refusal streak. */
const AUTH_REMINT_INTERVAL_MS = 10 * 60 * 1000;

/**
 * True for connection-level failures — the local transport behind
 * `previewUrl` is dead (refused, no route, no DNS, host unreachable),
 * not a remote 5xx or a logical error. These are the cases where calling
 * `recoverPreviewUrl` (e.g. Hetzner's SSH tunnel reopen) has a chance of
 * actually fixing anything.
 */
function isConnectionLevelError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code && CONNECTION_LEVEL_CODES.has(code)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  // node:http surfaces the underlying error message rather than a code on
  // some failure paths — match the well-known signatures too.
  return /\b(ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET|EPIPE)\b/.test(msg);
}
/** True for the preview proxy refusing our credential (an expired Daytona preview token). */
function isAuthRefusal(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /→ (401|403)\b/.test(msg);
}
const CONNECTION_LEVEL_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ECONNRESET',
  'EPIPE',
]);

export class CloudBoxPoller {
  private stopped = false;
  private cursor = 0;
  private currentBackoffMs = 0;
  private backoffWake: (() => void) | null = null;
  private loopPromise: Promise<void> | null = null;
  /**
   * Counts down from {@link FAST_MODE_DECAY_POLLS} after each 504. While > 0
   * the next poll uses {@link FAST_REQUEST_TIMEOUT_MS}. Successful polls
   * decrement, so a flaky edge converges back to the default timeout
   * within ~5 successful round-trips.
   */
  private fastModePolls = 0;
  /**
   * Mutable copy of `deps.previewUrl`. We don't read `deps.previewUrl`
   * directly after construction because `recoverPreviewUrl` may hand us a
   * new URL (e.g. Hetzner reopens its SSH ControlMaster and the `-L`
   * forward gets a new ephemeral local port).
   */
  private currentPreviewUrl: string;
  /** Mutable copy of `deps.previewToken`, which `recoverPreviewUrl` may re-mint. */
  private currentPreviewToken: string | undefined;
  /** Guards against recovery storms — at most one recovery attempt in flight. */
  private recovering: Promise<void> | null = null;
  /**
   * The in-flight `/bridge/poll` request, so {@link stop} can abort it instead
   * of waiting it out. Without this, `stop()` blocks for the remainder of the
   * current long-poll — measured at **26s** against a bridge that never answers
   * — and on an auto-resuming backend (e2b) that late request revives the very
   * box the caller just paused. A healthy bridge answers in milliseconds, so
   * this matters exactly when the box is slow or wedged.
   */
  private inFlight: ClientRequest | null = null;

  constructor(private deps: CloudBoxPollerDeps) {
    this.currentPreviewUrl = deps.previewUrl;
    this.currentPreviewToken = deps.previewToken;
  }

  start(): void {
    if (this.loopPromise) return;
    this.loopPromise = this.run().catch((err) => {
      this.stopped = true;
      this.log(`poller crashed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /**
   * Carry on with the handlers of a re-registration, when it names the same
   * bridge. False when this poller cannot serve it and must be replaced.
   */
  adopt(deps: CloudBoxPollerDeps): boolean {
    const sameBridge =
      (deps.previewUrl === this.deps.previewUrl || deps.previewUrl === this.currentPreviewUrl) &&
      deps.bridgeToken === this.deps.bridgeToken &&
      (deps.previewToken === this.deps.previewToken ||
        deps.previewToken === this.currentPreviewToken);
    if (this.stopped || !sameBridge) return false;
    this.deps = deps;
    // As for a new poller: from the first event (the box's relay may have restarted
    // and renumbered them), and at once if it was backing off from a box that was down.
    this.cursor = 0;
    this.backoffWake?.();
    return true;
  }

  /**
   * `cancelApprovals: false` lets approvals that are waiting carry on and answer
   * the box when they end (a poller replaced by a re-registration of the same
   * box: the box is still there).
   */
  async stop(opts: { cancelApprovals?: boolean } = {}): Promise<void> {
    this.stopped = true;
    // Abort the in-flight poll rather than waiting it out. `run()` treats an
    // abort after `stopped` as a normal shutdown, not a poll error.
    this.inFlight?.destroy();
    this.inFlight = null;
    // Approvals still waiting are refused (nobody can use the answer now);
    // an action already running finishes, as it always has.
    if (opts.cancelApprovals !== false) this.abort.abort();
    this.phaseChanged();
    if (this.loopPromise) await this.loopPromise;
    if (opts.cancelApprovals !== false) await Promise.allSettled([...this.running.keys()]);
  }

  /**
   * Post a `HostActionResult` back to the in-sandbox relay's
   * `/bridge/action-result`. The matching parked `/rpc` Promise resolves
   * and the in-box agent finally sees the answer.
   */
  async respond(actionId: string, result: HostActionResult): Promise<void> {
    try {
      await this.postActionResult(actionId, result);
    } catch (err) {
      // An action can finish long after the last poll (an approval waited an
      // hour), when the preview token has just expired: re-mint and send once more.
      if (!this.canRemintToken() || !isAuthRefusal(err)) throw err;
      await this.tryRecoverPreviewUrl({ onlyIfTokenChanged: true });
      await this.postActionResult(actionId, result);
    }
  }

  /**
   * A 401/403 means an expired preview token only on a bridge that carries one
   * (Daytona). Elsewhere it is the box refusing the bridge token, which no
   * re-mint fixes, and a recovery there would rebuild an SSH tunnel.
   */
  /**
   * Headers that authenticate a request to the in-box bridge. The bridge token
   * always rides in its own header. On a bridge behind a Daytona preview proxy
   * (it carries a preview token) the bearer is left out: that proxy reads
   * `Authorization: Bearer` as a Daytona access token and strips it. Elsewhere
   * the bearer stays, for in-box relays that predate the header.
   */
  private bridgeAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = { [BRIDGE_TOKEN_HEADER]: this.deps.bridgeToken };
    if (this.currentPreviewToken) {
      headers['x-daytona-preview-token'] = this.currentPreviewToken;
    } else {
      headers.Authorization = `Bearer ${this.deps.bridgeToken}`;
    }
    return headers;
  }

  private canRemintToken(): boolean {
    return this.currentPreviewToken !== undefined && this.deps.recoverPreviewUrl !== undefined;
  }

  private async postActionResult(actionId: string, result: HostActionResult): Promise<void> {
    const base = this.currentPreviewUrl.replace(/\/+$/, '');
    const url = new URL(`${base}/bridge/action-result`);
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? httpsRequest : httpRequest;
    const port = url.port.length > 0 ? Number.parseInt(url.port, 10) : isHttps ? 443 : 80;
    const body: BridgeActionResultBody = {
      id: actionId,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
    const payload = JSON.stringify(body);
    await new Promise<void>((resolve, reject) => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload).toString(),
      };
      Object.assign(headers, this.bridgeAuthHeaders());
      const req = transport(
        {
          host: url.hostname,
          port,
          method: 'POST',
          path: url.pathname,
          headers,
          timeout: REQUEST_TIMEOUT_MS,
        },
        (res) => {
          res.resume();
          if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) resolve();
          else reject(new Error(`bridge/action-result → ${String(res.statusCode)}`));
        },
      );
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('bridge/action-result timeout'));
      });
      req.write(payload);
      req.end();
    });
  }

  /**
   * Actions handed to `onAction` and not yet answered, and whether each is
   * parked on an approval. `stop()` waits for them.
   */
  private readonly running = new Map<Promise<void>, { holds: boolean; waiting: boolean }>();
  private readonly abort = new AbortController();
  private wake: (() => void) | null = null;

  private phaseChanged(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  /**
   * Resolves once no action is doing work: every one left is parked on an
   * approval. Polling waits for this, as it used to wait for each action. A
   * poll while work runs would let the in-box bridge expire that action (its
   * 15-minute clock only advances on a poll), and the box's next actions would
   * run beside it.
   */
  private async idle(): Promise<void> {
    while (!this.stopped && [...this.running.values()].some((s) => s.holds && !s.waiting)) {
      await new Promise<void>((r) => (this.wake = r));
    }
  }

  private dispatch(action: HostAction): void {
    const state = { holds: usesLane(action.method), waiting: false };
    const run: CloudActionRunHooks = {
      signal: this.abort.signal,
      receivedAt: Date.now(),
      waiting: (on) => {
        state.waiting = on;
        this.phaseChanged();
      },
    };
    const task: Promise<void> = this.handle(action, run).finally(() => {
      this.running.delete(task);
      this.phaseChanged();
    });
    this.running.set(task, state);
  }

  private async handle(action: HostAction, run: CloudActionRunHooks): Promise<void> {
    // Failures in the executor MUST still respond, so the in-box RPC unblocks.
    try {
      const respond = (r: HostActionResult): Promise<void> => this.respond(action.id, r);
      if (this.deps.onAction) {
        await this.deps.onAction(action, respond, run);
      } else {
        await respond({
          exitCode: 1,
          stdout: '',
          stderr: `host has no executor for action '${action.method}'\n`,
        });
      }
    } catch (err) {
      this.log(`action handler error: ${err instanceof Error ? err.message : String(err)}`);
      try {
        await this.respond(action.id, {
          exitCode: 1,
          stdout: '',
          stderr: `host action handler crashed: ${err instanceof Error ? err.message : String(err)}\n`,
        });
      } catch {
        // ignore
      }
    }
  }

  private log(line: string): void {
    this.deps.logger?.(`[cloud-poller ${this.deps.boxId}] ${line}`);
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      try {
        const body = await this.pollOnce();
        this.currentBackoffMs = 0;
        this.authRemintAt = undefined;
        if (body.events.length > 0) this.deps.onEvents?.(body.events);
        if (body.status != null) this.deps.onStatus?.(body.status);
        // An action waiting for an approval must not hold the box's other
        // actions, nor the polling that carries its events and status. Work
        // itself still runs one action at a time (executeCloudAction's lane),
        // and the next poll waits until nothing is working.
        for (const action of body.actions) this.dispatch(action);
        await this.idle();
        if (typeof body.cursor === 'number' && body.cursor > this.cursor) {
          this.cursor = body.cursor;
        }
      } catch (err) {
        // `stop()` destroys the in-flight request; that surfaces here as a
        // socket error. It's a clean shutdown, not a poll failure — logging it
        // would cry wolf on every pause, and falling through to the backoff /
        // preview-URL recovery below would be actively wrong.
        if (this.stopped) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('→ 504') || msg.includes('504:')) {
          // Edge proxy timeout — the box is likely fine; arm fast-mode so the
          // next polls clip the request short of the next 504 window.
          this.fastModePolls = FAST_MODE_DECAY_POLLS;
        }
        this.log(`poll error: ${msg}`);
        // A connection-level failure (`ECONNREFUSED`/`ENOTFOUND`/`EHOSTUNREACH`)
        // usually means the transport behind `currentPreviewUrl` is dead, not
        // that the box went away. Hetzner's SSH `-L` forward stops listening
        // when the ControlMaster dies (host sleep/wake, network blip); the
        // recovery hook reopens it and hands us a fresh URL.
        if (this.deps.recoverPreviewUrl && isConnectionLevelError(err)) {
          await this.tryRecoverPreviewUrl();
        } else if (this.canRemintToken() && isAuthRefusal(err) && this.mayRemintNow()) {
          // A refused credential: re-mint the preview token, ONCE per refusal
          // streak. Daytona mints a new token on every call, so "the token
          // changed" proves nothing; a 401 that survives a fresh token is the
          // box refusing the BRIDGE token, which no re-mint fixes, and must
          // keep backing off rather than call the API every 1.5 s.
          this.authRemintAt = Date.now();
          await this.tryRecoverPreviewUrl({ onlyIfTokenChanged: true });
        }
        await this.backoff();
      }
      // Successful poll decays fast-mode toward the default timeout.
      if (this.currentBackoffMs === 0 && this.fastModePolls > 0) {
        this.fastModePolls -= 1;
      }
      // Tight loop only when we got something fresh — otherwise yield briefly
      // so we don't spin under a misbehaving preview proxy.
      if (this.currentBackoffMs === 0) await delay(STOPPED_TICK_MS);
    }
  }

  private async backoff(): Promise<void> {
    this.currentBackoffMs =
      this.currentBackoffMs === 0
        ? BACKOFF_BASE_MS
        : Math.min(this.currentBackoffMs * 2, BACKOFF_MAX_MS);
    const wake = new AbortController();
    this.backoffWake = () => {
      this.currentBackoffMs = 0;
      wake.abort();
    };
    await delay(this.currentBackoffMs, undefined, { signal: wake.signal }).catch(() => {});
    this.backoffWake = null;
  }

  /**
   * When the last re-mint of this refusal streak happened (undefined: none, or
   * a poll got through since). A streak re-mints again only after
   * {@link AUTH_REMINT_INTERVAL_MS}, in case the token expired once more.
   */
  private authRemintAt: number | undefined;

  private mayRemintNow(): boolean {
    return (
      this.authRemintAt === undefined || Date.now() - this.authRemintAt >= AUTH_REMINT_INTERVAL_MS
    );
  }

  private async tryRecoverPreviewUrl(opts: { onlyIfTokenChanged?: boolean } = {}): Promise<void> {
    if (!this.deps.recoverPreviewUrl) return;
    // De-dupe: a poll storm shouldn't spawn N parallel recoveries.
    if (this.recovering) {
      await this.recovering;
      return;
    }
    this.recovering = (async () => {
      try {
        const recovered = await this.deps.recoverPreviewUrl!();
        const next =
          typeof recovered === 'object' && recovered !== null ? recovered.url : recovered;
        let tokenChanged = false;
        if (typeof recovered === 'object' && recovered?.token) {
          tokenChanged = recovered.token !== this.currentPreviewToken;
          if (tokenChanged) this.log('preview token re-minted');
          this.currentPreviewToken = recovered.token;
        }
        if (opts.onlyIfTokenChanged) {
          if (tokenChanged) this.currentBackoffMs = 0;
          if (typeof next === 'string' && next.length > 0) this.currentPreviewUrl = next;
          return;
        }
        if (typeof next === 'string' && next.length > 0 && next !== this.currentPreviewUrl) {
          this.log(`preview URL recovered: ${this.currentPreviewUrl} → ${next}`);
          this.currentPreviewUrl = next;
          // Drop the backoff so the next loop iteration retries immediately
          // against the fresh URL.
          this.currentBackoffMs = 0;
        } else if (typeof next === 'string' && next === this.currentPreviewUrl) {
          this.log('preview URL recovered (unchanged)');
          this.currentBackoffMs = 0;
        }
      } catch (err) {
        this.log(`preview URL recover failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.recovering = null;
      }
    })();
    await this.recovering;
  }

  private async pollOnce(): Promise<BridgePollResponse> {
    const base = this.currentPreviewUrl.replace(/\/+$/, '');
    const url = new URL(`${base}/bridge/poll?since=${String(this.cursor)}`);
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? httpsRequest : httpRequest;
    const port = url.port.length > 0 ? Number.parseInt(url.port, 10) : isHttps ? 443 : 80;
    const timeoutMs = this.fastModePolls > 0 ? FAST_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS;

    return new Promise<BridgePollResponse>((resolve, reject) => {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        ...this.bridgeAuthHeaders(),
      };
      const req = transport(
        {
          host: url.hostname,
          port,
          method: 'GET',
          path: `${url.pathname}${url.search}`,
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (status < 200 || status >= 300) {
              reject(new Error(`bridge/poll → ${String(status)}: ${text.slice(0, 200)}`));
              return;
            }
            try {
              const parsed = JSON.parse(text) as Partial<BridgePollResponse>;
              resolve({
                actions: Array.isArray(parsed.actions) ? (parsed.actions as HostAction[]) : [],
                events: Array.isArray(parsed.events) ? (parsed.events as RelayEvent[]) : [],
                status: parsed.status ?? null,
                cursor: typeof parsed.cursor === 'number' ? parsed.cursor : this.cursor,
              });
            } catch (err) {
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
          res.on('error', reject);
        },
      );
      this.inFlight = req;
      const done = (): void => {
        if (this.inFlight === req) this.inFlight = null;
      };
      req.on('close', done);
      req.on('error', (err) => {
        done();
        reject(err);
      });
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('bridge/poll timeout'));
      });
      req.end();
    });
  }
}

/**
 * Lifecycle helper: keep one poller per cloud box, start on register, stop on
 * forget. The host relay's `BoxRegistry` knows nothing about pollers; this
 * type sits alongside it.
 */
export class CloudBoxPollers {
  private readonly map = new Map<string, CloudBoxPoller>();

  /**
   * Idempotent. Every CLI call on a box re-registers it, so a live poller of the
   * same bridge is kept: replacing it aborts its poll, and the actions that poll
   * was about to return are lost (the bridge hands each one out once), leaving
   * the box to wait for their 15-minute expiry. A changed URL or token replaces
   * the poller.
   */
  start(boxId: string, deps: CloudBoxPollerDeps): void {
    const existing = this.map.get(boxId);
    if (existing?.adopt(deps)) return;
    if (existing) {
      void existing.stop({ cancelApprovals: false });
    }
    const poller = new CloudBoxPoller(deps);
    this.map.set(boxId, poller);
    poller.start();
  }

  async stop(boxId: string): Promise<void> {
    const p = this.map.get(boxId);
    if (!p) return;
    this.map.delete(boxId);
    await p.stop();
  }

  async stopAll(): Promise<void> {
    const ps = [...this.map.values()];
    this.map.clear();
    await Promise.all(ps.map((p) => p.stop()));
  }

  size(): number {
    return this.map.size;
  }
}
