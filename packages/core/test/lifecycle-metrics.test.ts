import { describe, expect, it } from 'vitest';
import {
  classifyLifecycleError,
  createStepClock,
  LIFECYCLE_ERROR_CATEGORIES,
  UserFacingError,
  type StepTiming,
} from '../src/index.js';

// Shapes of the provider error classes, rebuilt here because core cannot depend
// on the provider packages. Each mirrors the real constructor: the message
// format, `name`, and the status/code fields the classifier reads.
class HetznerApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(`hetzner ${String(statusCode)} ${code}: ${message}`);
    this.name = 'HetznerApiError';
  }
}
class DigitalOceanApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(`digitalocean ${String(statusCode)} ${code}: ${message}`);
    this.name = 'DigitalOceanApiError';
  }
}
/** `@daytonaio/sdk`: `this.name = new.target.name`, `statusCode`. */
class DaytonaError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = new.target.name;
  }
}
class DaytonaRateLimitError extends DaytonaError {}
class DaytonaAuthenticationError extends DaytonaError {}
class DaytonaTimeoutError extends DaytonaError {}
class DaytonaConnectionError extends DaytonaError {}
class DaytonaValidationError extends DaytonaError {}
/** `e2b`: plain `this.name = "<Class>"`. */
function e2bError(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}
/** `sandbox-vercel/src/vercel-rest.ts`. */
class VercelApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'VercelApiError';
  }
}
/** `@vercel/sandbox`'s APIError: `message` from options, status on `response`. */
function vercelSdkApiError(status: number, statusText: string, message = ''): Error {
  const e = new Error(statusText) as Error & { response: { status: number } };
  e.name = 'Error';
  e.message = message;
  e.response = { status };
  return e;
}

describe('classifyLifecycleError: hetzner (HetznerApiError)', () => {
  it('412 resource_unavailable during placement is capacity (failover.ts)', () => {
    expect(
      classifyLifecycleError(
        new HetznerApiError(412, 'resource_unavailable', 'error during placement'),
      ),
    ).toBe('capacity');
  });
  it('placement_error is capacity', () => {
    expect(
      classifyLifecycleError(new HetznerApiError(412, 'placement_error', 'placement failed')),
    ).toBe('capacity');
  });
  it('resource_limit_exceeded, as mapHetznerProvisionError wraps it, is quota', () => {
    const inner = new HetznerApiError(403, 'resource_limit_exceeded', 'server limit exceeded');
    const wrapped = new UserFacingError(
      `Hetzner refused to create the server: your account resource limit was exceeded (${inner.message}).`,
    );
    expect(classifyLifecycleError(inner)).toBe('quota');
    expect(classifyLifecycleError(wrapped)).toBe('quota');
    // The hub's lifecycle path only has the string.
    expect(classifyLifecycleError(wrapped.message)).toBe('quota');
  });
  it('429 rate_limit_exceeded is quota (retry.ts)', () => {
    expect(
      classifyLifecycleError(
        new HetznerApiError(429, 'rate_limit_exceeded', 'limit of 3600 requests per hour reached'),
      ),
    ).toBe('quota');
  });
  it('401 unauthorized is auth', () => {
    expect(
      classifyLifecycleError(new HetznerApiError(401, 'unauthorized', 'unable to authenticate')),
    ).toBe('auth');
  });
  it('a 5xx is provider-5xx', () => {
    expect(
      classifyLifecycleError(new HetznerApiError(503, 'server_error', 'please try again later')),
    ).toBe('provider-5xx');
    expect(classifyLifecycleError('hetzner 500 server_error: something went wrong')).toBe(
      'provider-5xx',
    );
  });
});

describe('classifyLifecycleError: digitalocean (DigitalOceanApiError)', () => {
  it('422 invalid image is image (Phase 0 backlog)', () => {
    expect(
      classifyLifecycleError(
        new DigitalOceanApiError(
          422,
          'unprocessable_entity',
          'You specified an invalid image for Droplet creation.',
        ),
      ),
    ).toBe('image');
  });
  it('the droplet limit 422 is quota (preflight.ts)', () => {
    expect(
      classifyLifecycleError(
        new DigitalOceanApiError(
          422,
          'unprocessable_entity',
          'creating this/these droplet(s) will exceed your droplet limit',
        ),
      ),
    ).toBe('quota');
  });
  it('a size not available in the region is capacity', () => {
    expect(
      classifyLifecycleError(
        new DigitalOceanApiError(
          422,
          'unprocessable_entity',
          'Size is not available in this region.',
        ),
      ),
    ).toBe('capacity');
  });
  it('a missing prepared base snapshot is image (backend.ts)', () => {
    expect(
      classifyLifecycleError(
        new Error(
          'no DigitalOcean base snapshot found — run `agentbox prepare --provider digitalocean` to bake one.',
        ),
      ),
    ).toBe('image');
    expect(
      classifyLifecycleError(
        "digitalocean: snapshot 'old-ckpt' not found in this account — it may have been deleted.",
      ),
    ).toBe('image');
  });
  it('429 is quota', () => {
    expect(
      classifyLifecycleError(
        new DigitalOceanApiError(429, 'too_many_requests', 'API Rate limit exceeded.'),
      ),
    ).toBe('quota');
  });
});

describe('classifyLifecycleError: docker pull (classifyPullFailure kinds)', () => {
  it('rate-limit is quota', () => {
    expect(
      classifyLifecycleError(
        'Error response from daemon: toomanyrequests: retry-after: 130.282µs, allowed: 44000/minute',
      ),
    ).toBe('quota');
  });
  it('not-found is image', () => {
    expect(
      classifyLifecycleError(
        'Error response from daemon: manifest unknown: manifest tagged by "dev-abc" is not found',
      ),
    ).toBe('image');
    expect(
      classifyLifecycleError(
        "Error response from daemon: pull access denied for agentbox/box, repository does not exist or may require 'docker login'",
      ),
    ).toBe('image');
    expect(
      classifyLifecycleError(
        "Unable to find image 'nope:latest' locally\ndocker: Error response from daemon: No such image: nope:latest",
      ),
    ).toBe('image');
  });
  it('unauthorized is auth', () => {
    expect(
      classifyLifecycleError(
        'Error response from daemon: Head "https://ghcr.io/v2/x/manifests/y": unauthorized: authentication required',
      ),
    ).toBe('auth');
  });
  it('network is network', () => {
    expect(
      classifyLifecycleError(
        'Error response from daemon: Get "https://ghcr.io/v2/": dial tcp: lookup ghcr.io: no such host',
      ),
    ).toBe('network');
  });
  it('a failed local build is image', () => {
    expect(
      classifyLifecycleError(
        'ERROR: failed to solve: process "/bin/sh -c apt-get update" did not complete successfully: exit code: 100',
      ),
    ).toBe('image');
  });
});

describe('classifyLifecycleError: daytona SDK errors', () => {
  it('DaytonaRateLimitError is quota', () => {
    expect(classifyLifecycleError(new DaytonaRateLimitError('Rate limit exceeded', 429))).toBe(
      'quota',
    );
  });
  it('the per-sandbox disk cap is quota (isResourceLimitError)', () => {
    expect(
      classifyLifecycleError(
        new DaytonaValidationError(
          'Disk request 20GB exceeds maximum allowed per sandbox (10GB)',
          400,
        ),
      ),
    ).toBe('quota');
  });
  it('DaytonaAuthenticationError is auth', () => {
    expect(
      classifyLifecycleError(new DaytonaAuthenticationError('Invalid API key provided', 401)),
    ).toBe('auth');
  });
  it('DaytonaTimeoutError is timeout', () => {
    expect(
      classifyLifecycleError(
        new DaytonaTimeoutError('Sandbox failed to become ready within the timeout period'),
      ),
    ).toBe('timeout');
  });
  it('DaytonaConnectionError is network', () => {
    expect(classifyLifecycleError(new DaytonaConnectionError('connect ECONNREFUSED'))).toBe(
      'network',
    );
  });
});

describe('classifyLifecycleError: e2b SDK errors', () => {
  it('RateLimitError is quota', () => {
    expect(
      classifyLifecycleError(
        e2bError('RateLimitError', 'Rate limit exceeded, please try again later.'),
      ),
    ).toBe('quota');
  });
  it('AuthenticationError is auth', () => {
    expect(
      classifyLifecycleError(
        e2bError('AuthenticationError', 'Unauthorized, please check your credentials.'),
      ),
    ).toBe('auth');
  });
  it('TimeoutError is timeout', () => {
    expect(
      classifyLifecycleError(
        e2bError(
          'TimeoutError',
          'Request timed out — the sandbox may not be running or the request took too long.',
        ),
      ),
    ).toBe('timeout');
  });
  it('TemplateError is image', () => {
    expect(
      classifyLifecycleError(
        e2bError('TemplateError', 'Template is not compatible with secured access'),
      ),
    ).toBe('image');
  });
  it('the exec out-of-memory explanation is oom (exec.ts, Phase 0)', () => {
    expect(
      classifyLifecycleError(
        'exec did not answer in 60s. The box is out of memory (MemAvailable 41 MB of 3.8 GB): something in it, often its own boot tasks, used it all.',
      ),
    ).toBe('oom');
  });
});

describe('classifyLifecycleError: vercel', () => {
  it('a 402 from the REST client is quota', () => {
    expect(
      classifyLifecycleError(new VercelApiError(402, 'Vercel API 402: Payment Required')),
    ).toBe('quota');
  });
  it('a 403 from the REST client is auth', () => {
    expect(
      classifyLifecycleError(
        new VercelApiError(403, "Vercel API 403: You don't have permission to access this team"),
      ),
    ).toBe('auth');
  });
  it('the SDK APIError reads response.status', () => {
    expect(classifyLifecycleError(vercelSdkApiError(429, 'Too Many Requests'))).toBe('quota');
    expect(classifyLifecycleError(vercelSdkApiError(502, 'Bad Gateway'))).toBe('provider-5xx');
  });
  it('a hub with no token is auth (hub-backend.ts)', () => {
    expect(classifyLifecycleError('No credentials for vercel — add them before baking.')).toBe(
      'auth',
    );
  });
});

describe('classifyLifecycleError: agent login', () => {
  it("the queue worker's re-login failure is agent-login", () => {
    expect(classifyLifecycleError(new Error('claude login failed'))).toBe('agent-login');
  });
  it("claude's own /login line is agent-login (detached-agent.ts)", () => {
    expect(classifyLifecycleError('Invalid API key · Please run /login')).toBe('agent-login');
  });
  it("the session check's rejected-login error is agent-login (detached-agent.ts)", () => {
    const e = new Error(
      'box claude credentials were rejected: the agent launched but its login is expired or refused',
    );
    expect(classifyLifecycleError(e, { step: 'agent-start' })).toBe('agent-login');
  });
  it('a 401 during agent-start is the agent, during provision the provider', () => {
    const e = new Error('request failed: 401 Unauthorized');
    expect(classifyLifecycleError(e, { step: 'agent-start' })).toBe('agent-login');
    expect(classifyLifecycleError(e, { step: 'provision' })).toBe('auth');
  });
});

describe('classifyLifecycleError: config vs capacity', () => {
  it('a type not offered in a real location is capacity (hetzner preflight.ts, live check)', () => {
    expect(
      classifyLifecycleError(
        'Hetzner server type "cx23" is not offered in location "ash".\nIt is available in: fsn1, hel1, nbg1.',
      ),
    ).toBe('capacity');
    expect(
      classifyLifecycleError('DigitalOcean size "s-2vcpu-4gb" is not offered in region "sgp1".'),
    ).toBe('capacity');
    // DigitalOcean cannot tell a sold-out region from a typo: capacity.
    expect(
      classifyLifecycleError(
        'DigitalOcean has no size offered in region "xyz9" right now (a region that does not exist looks the same).',
      ),
    ).toBe('capacity');
  });
  it('a location or size that does not exist is config', () => {
    expect(
      classifyLifecycleError(
        'Hetzner location "xyz9" does not exist. Known locations: ash, fsn1, hel1, hil, nbg1, sin.',
        { step: 'provision' },
      ),
    ).toBe('config');
    expect(
      classifyLifecycleError(
        'Hetzner server type "cx99" does not exist. Valid types include: cx23.',
      ),
    ).toBe('config');
    expect(classifyLifecycleError('DigitalOcean size "huge" does not exist.')).toBe('config');
  });
  it('a region the daytona base was not baked in is config', () => {
    expect(
      classifyLifecycleError(
        "The daytona base snapshot 'agentbox-base-e59708575fef-tphob1' exists in us, not in 'eu'. " +
          'Bake one there first: agentbox prepare --provider daytona --force --location eu. ' +
          'Or create without --location.',
        { step: 'provision' },
      ),
    ).toBe('config');
    expect(
      classifyLifecycleError(
        "The daytona base is a linux-vm snapshot, which runs only in us, not 'eu'. To use another region, re-bake it as a container.",
      ),
    ).toBe('config');
  });
  it('a config word inside an auth error stays auth', () => {
    expect(
      classifyLifecycleError('Unauthorized: workspace token does not exist for this org', {
        step: 'provision',
      }),
    ).toBe('auth');
  });
  it('an ARM type, an invalid agentbox.yaml and a missing workspace are config', () => {
    expect(
      classifyLifecycleError(
        'Hetzner server type "cax11" is arm (ARM). AgentBox base snapshots are x86-only, so ARM types (e.g. `cax*`) are not supported.',
      ),
    ).toBe('config');
    expect(
      classifyLifecycleError('agentbox.yaml validation failed:\n  tasks.install: expected object'),
    ).toBe('config');
    expect(
      classifyLifecycleError(
        'workspace /tmp/gone does not exist — the project it belongs to points at a path that is gone.',
      ),
    ).toBe('config');
    expect(classifyLifecycleError('workspace does not exist: /tmp/gone')).toBe('config');
  });
});

describe('classifyLifecycleError: git push', () => {
  it("GitHub's missing workflow scope is auth", () => {
    expect(
      classifyLifecycleError(
        '! [remote rejected] main -> main (refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)',
        { step: 'push' },
      ),
    ).toBe('auth');
  });
});

describe('classifyLifecycleError: the image step', () => {
  it('a 403 or an unauthorized pull while fetching the image is image, not the provider token', () => {
    expect(
      classifyLifecycleError('curl: (22) The requested URL returned error: 403', { step: 'image' }),
    ).toBe('image');
    expect(
      classifyLifecycleError(
        'Error response from daemon: Head "https://ghcr.io/v2/x/manifests/y": unauthorized: authentication required',
        { step: 'image' },
      ),
    ).toBe('image');
    // A provider API 401 during the image step (a snapshot lookup) is the token.
    expect(
      classifyLifecycleError('hetzner 401 unauthorized: unable to authenticate', { step: 'image' }),
    ).toBe('auth');
    // Outside the image step the same text is the credential it names.
    expect(
      classifyLifecycleError('unauthorized: authentication required', { step: 'provision' }),
    ).toBe('auth');
  });
});

describe('classifyLifecycleError: checkpoints', () => {
  it('a missing checkpoint is image (docker create.ts, cloud-provider.ts)', () => {
    expect(classifyLifecycleError('checkpoint not found: no-such-checkpoint')).toBe('image');
    expect(
      classifyLifecycleError(
        "checkpoint snapshot 'ckpt-1' has expired or been deleted; starting a fresh box",
      ),
    ).toBe('image');
  });
});

describe('classifyLifecycleError: precedence', () => {
  it('an outage during agent-login stays network, not a login problem', () => {
    expect(
      classifyLifecycleError('connect ECONNREFUSED /var/run/docker.sock', { step: 'agent-login' }),
    ).toBe('network');
    // Nothing in the text says login: it stays unknown.
    expect(classifyLifecycleError('weird', { step: 'agent-login' })).toBe('unknown');
    expect(classifyLifecycleError("can't find session: claude", { step: 'agent-start' })).toBe(
      'unknown',
    );
  });
  it('a provider 401 during provision is auth even when it says API Error', () => {
    expect(classifyLifecycleError('API Error: 401 Unauthorized', { step: 'provision' })).toBe(
      'auth',
    );
  });
  it('a plain SIGKILL exit is not oom, an org memory cap is quota', () => {
    expect(classifyLifecycleError('container exited with code 137')).not.toBe('oom');
    expect(classifyLifecycleError('memory limit exceeded for organization')).toBe('quota');
  });
  it("claude's credit balance is a quota", () => {
    expect(classifyLifecycleError('Credit balance is too low')).toBe('quota');
  });
});

describe('classifyLifecycleError: generic', () => {
  it('an OOM kill wins over everything', () => {
    expect(classifyLifecycleError('agentbox-ctl daemon exited with code 137 (oom-kill)')).toBe(
      'oom',
    );
  });
  it('socket errors are network', () => {
    const e = Object.assign(new Error('connect ECONNRESET 1.2.3.4:443'), { code: 'ECONNRESET' });
    expect(classifyLifecycleError(e)).toBe('network');
    expect(classifyLifecycleError(new TypeError('fetch failed'))).toBe('network');
    expect(
      classifyLifecycleError('ssh: connect to host 1.2.3.4 port 22: Connection timed out'),
    ).toBe('network');
  });
  it('a step that ran out of its budget is timeout', () => {
    expect(classifyLifecycleError('agentbox-ctl daemon did not become reachable within 60s')).toBe(
      'timeout',
    );
  });
  it('walks cause', () => {
    const e = new Error('create failed', {
      cause: new HetznerApiError(412, 'resource_unavailable', 'error during placement'),
    });
    expect(classifyLifecycleError(e)).toBe('capacity');
  });
  it('anything else is unknown', () => {
    expect(classifyLifecycleError(new Error('git worktree add failed'))).toBe('unknown');
    expect(classifyLifecycleError(undefined)).toBe('unknown');
  });
  it('only answers with the enum', () => {
    expect(LIFECYCLE_ERROR_CATEGORIES).toContain(classifyLifecycleError('weird'));
  });
});

describe('createStepClock', () => {
  it('records phases in order, the failing one ok:false', () => {
    let t = 0;
    const seen: StepTiming[] = [];
    const lines: string[] = [];
    const clock = createStepClock(
      { onStep: (s) => seen.push(s), onLog: (l) => lines.push(l) },
      () => t,
    );
    clock.begin('preflight');
    t = 10;
    clock.begin('provision');
    t = 35;
    expect(clock.current()).toBe('provision');
    clock.end(false);
    clock.end(); // idempotent
    expect(seen).toEqual([
      { step: 'preflight', ms: 10, ok: true },
      { step: 'provision', ms: 25, ok: false },
    ]);
    expect(clock.steps()).toEqual(seen);
    expect(lines).toEqual([
      '--- BEGIN preflight ---',
      '--- END preflight (10ms) ---',
      '--- BEGIN provision ---',
      '--- FAIL provision (25ms) ---',
    ]);
  });
  it('re-entering the open step continues it', () => {
    let t = 0;
    const clock = createStepClock({}, () => t);
    clock.begin('agent-login');
    t = 5;
    clock.begin('preflight'); // the worker
    t = 9;
    clock.begin('preflight'); // the provider's own first step
    t = 20;
    clock.begin('image');
    clock.end();
    expect(clock.steps().map((s) => [s.step, s.ms])).toEqual([
      ['agent-login', 5],
      ['preflight', 15],
      ['image', 0],
    ]);
  });

  it('a throwing recorder never breaks the clock', () => {
    const clock = createStepClock({
      onStep: () => {
        throw new Error('boom');
      },
    });
    clock.begin('image');
    expect(() => clock.end()).not.toThrow();
  });
});
