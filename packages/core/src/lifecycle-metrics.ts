// Lifecycle timing and error categories (docs/sandbox-benchmark-plan.md,
// Phase 1). The step names and the category enum are the vocabulary Phases 4-6
// chart and aggregate across providers and hubs: append, never rename.

/**
 * Every step name a create or lifecycle op records. Shared across providers so
 * a chart can line them up; a provider skips what it has no equivalent for, and
 * a step only one provider has gets its own name here rather than a forced fit.
 */
export const LIFECYCLE_STEPS = [
  // create, in order
  'preflight',
  'image',
  'prepare-workspace',
  'provision',
  'seed-workspace',
  'install-agents',
  'push-credentials',
  'carry',
  'bootstrap',
  'register',
  // the workers around a create
  'clone-repo',
  /** The login freshness check: fast unless it is the failure. */
  'agent-login',
  /**
   * A browser re-login the check started. Mostly a human's wait, so a boot-time
   * chart leaves it out.
   */
  'agent-relogin',
  'agent-start',
  /** A service agent's identity restore (`--restore`), after its box is up. */
  'restore',
  /**
   * Job bookkeeping after the last step. Recorded only as the failing step of a
   * job that threw with no step open, so a failed job always ends `ok: false`.
   */
  'finalize',
  // single-step lifecycle ops, timed at the hub boundary
  'start',
  'stop',
  'pause',
  'resume',
  'checkpoint',
  'push',
] as const;

export type LifecycleStep = (typeof LIFECYCLE_STEPS)[number];

export function isLifecycleStep(s: string): s is LifecycleStep {
  return (LIFECYCLE_STEPS as readonly string[]).includes(s);
}

/** One finished step. A failed create ends with its failing step `ok: false`. */
export interface StepTiming {
  step: LifecycleStep;
  ms: number;
  ok: boolean;
}

export const LIFECYCLE_ERROR_CATEGORIES = [
  /** Valid request, none available right now (or not sold in that valid place). */
  'capacity',
  /**
   * The user's own configuration: a size or location that does not exist, an
   * invalid `agentbox.yaml`, a bad flag. Not the provider's fault, so a failure
   * rate chart can leave it out.
   */
  'config',
  'quota',
  'auth',
  'network',
  'timeout',
  'image',
  'provider-5xx',
  'agent-login',
  'oom',
  'unknown',
] as const;

export type LifecycleErrorCategory = (typeof LIFECYCLE_ERROR_CATEGORIES)[number];

export function isLifecycleErrorCategory(s: string): s is LifecycleErrorCategory {
  return (LIFECYCLE_ERROR_CATEGORIES as readonly string[]).includes(s);
}

export interface StepClock {
  /** End the running step (ok) and start `step`; a no-op when `step` is the one running. */
  begin(step: LifecycleStep): void;
  /** End the running step, if any. */
  end(ok?: boolean): void;
  /** The step running now, if any. */
  current(): LifecycleStep | undefined;
  /** Everything recorded so far, in order. */
  steps(): StepTiming[];
}

/**
 * A phase clock for a long linear function: `begin('image')` closes whatever
 * step was open and opens the next, so a 1000-line create gains timing from a
 * marker per phase instead of a wrapper per block. The caller ends it once,
 * `end(false)` from its catch so the failing step is the one recorded as such.
 *
 * Writes the same BEGIN/END/FAIL markers `CommandLog.step()` does, so the create
 * log and the recorded steps come from one clock.
 */
export function createStepClock(
  sink: { onStep?: (s: StepTiming) => void; onLog?: (line: string) => void } = {},
  now: () => number = Date.now,
): StepClock {
  const done: StepTiming[] = [];
  let open: { step: LifecycleStep; t0: number } | undefined;
  const close = (ok: boolean): void => {
    if (!open) return;
    const t: StepTiming = { step: open.step, ms: Math.max(0, now() - open.t0), ok };
    open = undefined;
    done.push(t);
    sink.onLog?.(
      ok
        ? `--- END ${t.step} (${String(t.ms)}ms) ---`
        : `--- FAIL ${t.step} (${String(t.ms)}ms) ---`,
    );
    try {
      sink.onStep?.(t);
    } catch {
      /* a recorder must never fail the create */
    }
  };
  return {
    begin(step) {
      // Re-entering the open step continues it: a worker that opens `preflight`
      // and a provider whose own first step is `preflight` record one entry.
      if (open?.step === step) return;
      close(true);
      open = { step, t0: now() };
      sink.onLog?.(`--- BEGIN ${step} ---`);
    },
    end(ok = true) {
      close(ok);
    },
    current: () => open?.step,
    steps: () => [...done],
  };
}

// ── the classifier ──

/** What the classifier reads off an error object, the chain of causes included. */
interface ErrorFacts {
  names: string[];
  statuses: number[];
  codes: string[];
  text: string;
}

function factsOf(err: unknown): ErrorFacts {
  const facts: ErrorFacts = { names: [], statuses: [], codes: [], text: '' };
  const texts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur !== undefined && cur !== null; depth++) {
    if (typeof cur === 'string') {
      texts.push(cur);
      break;
    }
    if (typeof cur !== 'object') {
      texts.push(String(cur));
      break;
    }
    const o = cur as Record<string, unknown>;
    if (typeof o.name === 'string') facts.names.push(o.name);
    // HetznerApiError / DigitalOceanApiError / DaytonaError: `statusCode`;
    // VercelApiError: `status`; Vercel SDK APIError: `response.status`.
    for (const v of [
      o.statusCode,
      o.status,
      (o.response as { status?: unknown } | undefined)?.status,
    ]) {
      if (typeof v === 'number' && v >= 100 && v < 600) facts.statuses.push(v);
    }
    if (typeof o.code === 'string') facts.codes.push(o.code.toLowerCase());
    if (typeof o.message === 'string') texts.push(o.message);
    if (typeof o.stderr === 'string') texts.push(o.stderr);
    cur = o.cause;
  }
  facts.text = texts.join('\n').toLowerCase();
  return facts;
}

const has = (f: ErrorFacts, re: RegExp): boolean => re.test(f.text);

/** An error from a provider's own API client, whose 401/403 means the provider token. */
function providerApiError(f: ErrorFacts): boolean {
  return (
    f.names.some((n) =>
      ['HetznerApiError', 'DigitalOceanApiError', 'VercelApiError', 'AuthenticationError'].includes(
        n,
      ),
    ) ||
    f.names.some((n) => n.startsWith('Daytona')) ||
    /\b(hetzner|digitalocean) 40[13]\b|vercel api 40[13]|hcloud_token|run `agentbox [a-z-]+ login`/.test(
      f.text,
    )
  );
}
const named = (f: ErrorFacts, ...names: string[]): boolean =>
  f.names.some((n) => names.includes(n));
const coded = (f: ErrorFacts, ...codes: string[]): boolean =>
  f.codes.some((c) => codes.includes(c));
const status = (f: ErrorFacts, pred: (s: number) => boolean): boolean => f.statuses.some(pred);

/** Steps where an auth failure is the agent's login, not the provider's token. */
const AGENT_STEPS: ReadonlySet<string> = new Set(['agent-login', 'agent-relogin', 'agent-start']);

/**
 * The agent's own "log in again" answers: claude's transcript and TUI lines
 * (`detached-agent.ts`), the queue worker's re-login failure.
 */
const AGENT_LOGIN_RE =
  /please run \/login|invalid authentication credentials|claude login failed|login expired|credentials were rejected|re-?login (failed|required)|oauth token (has )?expired/;

const OOM_RE = /\boom\b|out of memory|oom-?kill|cannot allocate memory|\bkilled\b.*\bmemory\b/;

const QUOTA_RE =
  /resource_limit_exceeded|rate_limit_exceeded|rate limit|too many requests|toomanyrequests|droplet limit|exceeds maximum allowed|quota|limit exceeded|limit reached|maximum number of (concurrent|sandboxes)|concurrent sandboxes|payment required|insufficient (funds|credits|balance)|credit balance is too low|usage limit/;

const CAPACITY_RE =
  /resource_unavailable|placement_error|error during placement|no capacity|out of capacity|insufficient capacity|sold out|is not available in (this|that) (region|location)|size is not available|not available in this region|no available runners|server type .* (is )?unavailable|is not offered in (location|region)|no size offered in region/;

// Hetzner/DigitalOcean preflight say "does not exist" for a size or location
// nobody sells (a typo), and "is not offered in" for a real place that lacks
// the size: the first is config, the second capacity.
const CONFIG_RE =
  /(server type|size|location|region) "[^"]*" (does not exist|is deprecated)|arm types .* are not supported|agentbox\.yaml validation failed|yaml parse error|ignoring invalid size|unknown provider|unknown remote-docker host|workspace (\S+ )?does not exist|exists in [^']*, not in '|runs only in \S+, not '/;

const AUTH_RE =
  /\b(http|status|error)[: ]*40[13]\b|\bunauthorized\b|unauthenticated|unable to authenticate|authentication (failed|required|error)|\bforbidden\b|invalid (api )?(token|key)|token (is )?(invalid|expired|revoked)|no credentials for|credentials? (are )?(missing|invalid)|permission denied \(publickey|(?<!pull )access denied|not authorized|hcloud_token|run `agentbox [a-z-]+ login`|refusing to allow an? (oauth|github) app|without `?workflow`? scope/;

const IMAGE_RE =
  /invalid image|manifest unknown|no such manifest|pull access denied|repository does not exist|no such image|image .*not found|(snapshot|checkpoint) .*(not found|no longer exists|does not exist|has expired)|checkpoint not found|base snapshot found|template .*not found|failed to solve|failed to build|run `agentbox prepare|build failed|buildkit/;

const TIMEOUT_RE =
  /timed out|timeout exceeded|deadline exceeded|did not become (ready|reachable)|took too long|attempt timeout/;

const FIVE_XX_RE =
  /\b(hetzner|digitalocean|vercel api|daytona|e2b)\s+5\d\d\b|internal server error|bad gateway|service unavailable|gateway time-?out|\b50[0-4] (internal|bad|service|gateway)/;

const NETWORK_RE =
  /econnreset|econnrefused|enotfound|eai_again|etimedout|ehostunreach|enetunreach|socket hang up|fetch failed|network (error|is unreachable)|dial tcp|no such host|temporary failure in name resolution|tls handshake|connection (refused|reset|closed)|could not resolve host|ssh: connect to host|connection timed out/;

const NETWORK_CODES = [
  'econnreset',
  'econnrefused',
  'enotfound',
  'eai_again',
  'etimedout',
  'ehostunreach',
  'enetunreach',
  'und_err_connect_timeout',
  'und_err_socket',
];

export interface ClassifyContext {
  /** The step that failed, when the caller knows it (decides agent-login vs auth). */
  step?: string;
}

/**
 * Map a lifecycle failure onto {@link LIFECYCLE_ERROR_CATEGORIES}.
 *
 * Reads the error's class name, status and code where the object is still at
 * hand, and always the text: the providers wrap their API errors in
 * `UserFacingError` with the original message kept, and the hub's lifecycle
 * path only ever sees `{ ok: false, error: string }`. Order matters: a throttle
 * also says "unauthorized" on some registries, a memory kill says "killed".
 */
export function classifyLifecycleError(
  err: unknown,
  ctx: ClassifyContext = {},
): LifecycleErrorCategory {
  const facts = factsOf(err);
  const category = classifyFacts(facts);
  // During the agent's own steps an auth failure is its login. Anything else
  // there (an outage, a session that never came up) stays itself: only a login
  // signal in the text makes it `agent-login`.
  if (ctx.step !== undefined && AGENT_STEPS.has(ctx.step) && category === 'auth') {
    return 'agent-login';
  }
  // During the image step a 403 is the registry, a CDN or an installer
  // refusing the download (the Claude installer 403s datacenter IPs), not the
  // provider token: the image is what failed.
  // The cloud image step also asks the provider's own API (a snapshot or
  // template lookup), and a 401 from that is still the provider token.
  if (ctx.step === 'image' && category === 'auth' && !providerApiError(facts)) return 'image';
  return category;
}

function classifyFacts(f: ErrorFacts): LifecycleErrorCategory {
  if (has(f, OOM_RE)) return 'oom';
  if (has(f, AGENT_LOGIN_RE)) return 'agent-login';
  if (
    named(f, 'RateLimitError', 'DaytonaRateLimitError') ||
    status(f, (s) => s === 429 || s === 402) ||
    coded(f, 'resource_limit_exceeded', 'rate_limit_exceeded') ||
    has(f, QUOTA_RE)
  ) {
    return 'quota';
  }
  if (coded(f, 'resource_unavailable', 'placement_error') || has(f, CAPACITY_RE)) {
    return 'capacity';
  }
  if (
    named(
      f,
      'AuthenticationError',
      'GitAuthError',
      'DaytonaAuthenticationError',
      'DaytonaAuthorizationError',
      'OAuthError',
    ) ||
    status(f, (s) => s === 401 || s === 403) ||
    has(f, AUTH_RE)
  ) {
    return 'auth';
  }
  // After auth: a config phrase inside an auth error is still the credential.
  if (has(f, CONFIG_RE)) return 'config';
  if (named(f, 'TemplateError', 'BuildError') || has(f, IMAGE_RE)) return 'image';
  // Before the timeout check: an ssh or socket timeout is the network's, not a
  // step that ran out of its own budget.
  if (
    named(f, 'DaytonaConnectionError') ||
    coded(f, ...NETWORK_CODES) ||
    has(f, /ssh: connect to host|etimedout|econnreset|econnrefused|enotfound|eai_again/)
  ) {
    return 'network';
  }
  if (
    named(f, 'TimeoutError', 'DaytonaTimeoutError', 'AttemptTimeoutError', 'AbortError') ||
    has(f, TIMEOUT_RE)
  ) {
    return 'timeout';
  }
  if (status(f, (s) => s >= 500) || has(f, FIVE_XX_RE)) return 'provider-5xx';
  if (has(f, NETWORK_RE)) return 'network';
  return 'unknown';
}
