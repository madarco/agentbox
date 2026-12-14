import { timingSafeEqual } from 'node:crypto';
import { DEFAULT_ORGANIZATION_ID, DEFAULT_TEAM_ID } from '@agentbox/core';
import { NextResponse, type NextRequest } from 'next/server';
import { authMode, cookieSecure, hubProfile, HUB_TOKEN_COOKIE } from '@/lib/auth-config';
import { requiredLevel, roleAllows, twoFactorOwedDecision } from '@/lib/access-policy';
import { API_PUBLIC, isApiSurface } from '@/lib/api-surface';
import {
  getRoleDisplayName,
  isValidRole,
  LEAST_PRIVILEGED_ROLE,
  toMemberRole,
} from '@/lib/permissions';
import {
  DEVICE_ID_HEADER,
  DEVICE_ORGANIZATION_HEADER,
  DEVICE_TEAM_HEADER,
  DEVICE_USER_HEADER,
  DEVICE_ROLE_HEADER,
  MCP_GRANT_HEADER,
  parseMcpGrantStamp,
} from '@/lib/peer';
import { hubOrigin, mcpChallenge, MCP_RESOURCE_PATH } from '@/app/(mcp-clients)/lib/oauth';
import { ACTOR_HEADER } from '@/lib/request-actor';
import {
  gateScope,
  HUB_SCOPE_PATH,
  stampScope,
  type DeviceTenant,
  type RequestScope,
  type SessionMembership,
} from '@/lib/request-scope';
import { readCookieEvidence } from '@/lib/session-cookie';
import {
  csrfOutcome,
  gateActor,
  gateCredential,
  gateOutcome,
  sessionProbeOrigin,
  signinRedirectPath,
  type GateInput,
  type GateOutcome,
  type ProbeResult,
} from '@/lib/session-gate';

/** Constant-time string compare (equal-length guard first). */
function tokenEq(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

// Marks the middleware's own session probe so it can never recurse, however the
// matcher below is edited later.
const PROBE_HEADER = 'x-agentbox-session-probe';
// The probe is loopback (or, on vercel, same-origin) — anything slower than this
// is a broken session store, and a broken session store must deny, not hang.
const PROBE_TIMEOUT_MS = 2_000;

function bearerOf(request: NextRequest): string {
  const h = request.headers.get('authorization');
  const m = h ? /^Bearer\s+(.+)$/i.exec(h) : null;
  return m ? m[1].trim() : '';
}

function apiUnauthorized(request?: NextRequest): NextResponse {
  // An MCP client discovers the OAuth server from this header (RFC 9728).
  // Not on vercel: the grant service runs only in the embedded server.
  const mcp = request?.nextUrl.pathname === MCP_RESOURCE_PATH && hubProfile() !== 'vercel';
  return NextResponse.json(
    {
      error: {
        code: 'unauthorized',
        message: 'Missing or invalid credentials. Send Authorization: Bearer <hub token>.',
      },
    },
    {
      status: 401,
      ...(mcp
        ? {
            headers: {
              'www-authenticate': mcpChallenge(hubOrigin(request, process.env.BETTER_AUTH_URL)),
            },
          }
        : {}),
    },
  );
}

/** The MCP grant server.ts verified for this request, on `/api/mcp` only. */
function mcpGrantTenantOf(request: NextRequest): DeviceTenant | null {
  if (hubProfile() === 'vercel' || request.nextUrl.pathname !== MCP_RESOURCE_PATH) return null;
  const stamp = parseMcpGrantStamp(request.headers.get(MCP_GRANT_HEADER));
  if (!stamp) return null;
  return {
    organizationId: stamp.organizationId,
    teamId: stamp.teamId,
    userId: stamp.userId,
    ...(isValidRole(stamp.role) ? { role: stamp.role } : {}),
  };
}

function deviceRoleOf(request: NextRequest): Pick<DeviceTenant, 'role'> {
  const role = (request.headers.get(DEVICE_ROLE_HEADER) ?? '').trim();
  return isValidRole(role) ? { role } : {};
}

/** The organization server.ts stamped for the verified device, if any. */
function deviceTenantOf(request: NextRequest): DeviceTenant | null {
  if (hubProfile() === 'vercel') return null;
  const organizationId = (request.headers.get(DEVICE_ORGANIZATION_HEADER) ?? '').trim();
  if (!organizationId) return null;
  return {
    organizationId,
    teamId: (request.headers.get(DEVICE_TEAM_HEADER) ?? '').trim() || null,
    userId: (request.headers.get(DEVICE_USER_HEADER) ?? '').trim() || null,
    ...deviceRoleOf(request),
  };
}

/** Everything the gate can read synchronously off the request and the env. */
function readGateInput(request: NextRequest): GateInput {
  const mode = authMode();
  const pathname = request.nextUrl.pathname;
  const surface = isApiSurface(pathname) ? 'api' : 'page';

  const bearer = bearerOf(request);
  const expectedToken = process.env.AGENTBOX_HUB_TOKEN ?? '';
  const providedQueryToken = request.nextUrl.searchParams.get('token') ?? '';
  const cookieToken = request.cookies.get(HUB_TOKEN_COOKIE)?.value ?? '';
  const queryTokenOk = Boolean(expectedToken) && tokenEq(providedQueryToken, expectedToken);

  const apiKey = process.env.AGENTBOX_HUB_API_KEY ?? '';
  // Trusted only from the embedded server, which strips the client's copy and
  // sets it after verifying the Bearer (lib/peer.ts). Vercel has no such server.
  const deviceId =
    hubProfile() === 'vercel' ? '' : (request.headers.get(DEVICE_ID_HEADER) ?? '').trim();
  const mcpGrantId =
    hubProfile() === 'vercel' || pathname !== MCP_RESOURCE_PATH
      ? ''
      : (parseMcpGrantStamp(request.headers.get(MCP_GRANT_HEADER))?.id ?? '');

  return {
    mode,
    surface,
    publicPath: API_PUBLIC.has(pathname),
    bearerApiKeyOk: Boolean(apiKey) && tokenEq(bearer, apiKey),
    ...(deviceId ? { deviceId } : {}),
    ...(mcpGrantId ? { mcpGrantId } : {}),
    hubTokenOk:
      Boolean(expectedToken) &&
      (tokenEq(bearer, expectedToken) || tokenEq(cookieToken, expectedToken) || queryTokenOk),
    hubTokenFromQuery: queryTokenOk,
    ...(expectedToken
      ? tokenEq(bearer, expectedToken)
        ? { hubTokenVia: 'bearer' as const }
        : queryTokenOk
          ? { hubTokenVia: 'query' as const }
          : tokenEq(cookieToken, expectedToken)
            ? { hubTokenVia: 'cookie' as const }
            : {}
      : {}),
    evidence: { kind: 'absent' },
    probe: 'skipped',
    now: Date.now(),
  };
}

/**
 * The authoritative session check: ask the hub's own better-auth endpoint, which
 * owns the one database handle. Doing it over HTTP rather than importing the auth
 * instance keeps `pg` / `node:sqlite` out of the middleware bundle entirely — `pg`
 * is in `serverExternalPackages`, which does not cover middleware, and a second
 * sqlite handle on `auth.db` would contend with the server's own (the node-sqlite
 * dialect sets no busy timeout, so contention throws rather than waits).
 *
 * better-auth re-mints the short-lived `session_data` cookie on this call, so the
 * caller forwards its `set-cookie` and the next few minutes are answered by the
 * crypto path with no probe at all.
 *
 * Fails closed: a non-2xx, a throw or a timeout is `error`, which denies. That is
 * also what covers the window between the socket opening and the auth tables
 * existing on a cold start.
 */
async function probeSession(
  request: NextRequest,
): Promise<{ result: ProbeResult; setCookie: string[] }> {
  if (request.headers.get(PROBE_HEADER)) return { result: 'error', setCookie: [] };
  const cookie = request.headers.get('cookie');
  if (!cookie) return { result: 'invalid', setCookie: [] };
  const origin = sessionProbeOrigin({
    profile: hubProfile(),
    requestOrigin: request.nextUrl.origin,
    hubPort: process.env.AGENTBOX_HUB_PORT,
  });
  try {
    const res = await fetch(new URL('/api/auth/get-session', origin), {
      headers: { cookie, [PROBE_HEADER]: '1', accept: 'application/json' },
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return { result: 'error', setCookie: [] };
    // No session is `200` with a literal `null` body, not an error status.
    const body = (await res.json()) as { session?: unknown } | null;
    return {
      result: body?.session ? 'valid' : 'invalid',
      setCookie: res.headers.getSetCookie(),
    };
  } catch {
    return { result: 'error', setCookie: [] };
  }
}

/**
 * The signed-in caller's user id, organization, team and role, from `/api/auth/hub-scope`
 * (lib/auth-scope.ts) over the same loopback as {@link probeSession}. Runs on
 * every request of a session, never cached here: the cookie cache would keep a
 * removed member's role for five minutes. `null` is a user in no organization,
 * `signed-out` a session the store no longer knows (denied like a failed probe),
 * `error` a store that did not answer (503: the user may well be signed in).
 */
async function sessionMembership(request: NextRequest): Promise<{
  membership: SessionMembership | null | 'signed-out' | 'error';
  setCookie: string[];
}> {
  const cookie = request.headers.get('cookie');
  if (!cookie) return { membership: 'error', setCookie: [] };
  const origin = sessionProbeOrigin({
    profile: hubProfile(),
    requestOrigin: request.nextUrl.origin,
    hubPort: process.env.AGENTBOX_HUB_PORT,
  });
  try {
    const res = await fetch(new URL(HUB_SCOPE_PATH, origin), {
      headers: { cookie, [PROBE_HEADER]: '1', accept: 'application/json' },
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    // better-auth's session middleware refuses a session it does not know.
    if (res.status === 401) return { membership: 'signed-out', setCookie: [] };
    if (!res.ok) return { membership: 'error', setCookie: [] };
    const body = (await res.json()) as Partial<SessionMembership> | null;
    const membership =
      body && typeof body.organizationId === 'string' && body.organizationId
        ? {
            ...(typeof body.userId === 'string' && body.userId ? { userId: body.userId } : {}),
            organizationId: body.organizationId,
            teamId: typeof body.teamId === 'string' && body.teamId ? body.teamId : null,
            role: toMemberRole(body.role),
            twoFactorOwed: body.twoFactorOwed === true,
          }
        : null;
    return { membership, setCookie: res.headers.getSetCookie() };
  } catch {
    return { membership: 'error', setCookie: [] };
  }
}

function membershipUnavailable(request: NextRequest): NextResponse {
  const message = 'The hub could not read your organization membership in time. Retry in a moment.';
  const path = request.nextUrl.pathname;
  if (path === '/api/rpc' || path.startsWith('/api/rpc/')) {
    return NextResponse.json(
      { json: { defined: false, code: 'backend_unavailable', status: 503, message } },
      { status: 503 },
    );
  }
  return isApiSurface(path)
    ? NextResponse.json({ error: { code: 'backend_unavailable', message } }, { status: 503 })
    : new NextResponse(message, { status: 503, headers: { 'content-type': 'text/plain' } });
}

function forbidden(request: NextRequest, message: string): NextResponse {
  const path = request.nextUrl.pathname;
  // `/api/rpc` answers in oRPC's RPC error body, which the pages' RPCLink decodes.
  if (path === '/api/rpc' || path.startsWith('/api/rpc/')) {
    return NextResponse.json(
      { json: { defined: false, code: 'forbidden', status: 403, message } },
      { status: 403 },
    );
  }
  return isApiSurface(path)
    ? NextResponse.json({ error: { code: 'forbidden', message } }, { status: 403 })
    : new NextResponse(message, { status: 403, headers: { 'content-type': 'text/plain' } });
}

function csrfRefusal(kind: 'cross-site' | 'not-json'): NextResponse {
  return kind === 'cross-site'
    ? NextResponse.json(
        {
          error: {
            code: 'csrf_rejected',
            message:
              "Cross-site request refused: a cookie-authenticated write must come from the hub's own pages. API clients send Authorization: Bearer <token>.",
          },
        },
        { status: 403 },
      )
    : NextResponse.json(
        {
          error: {
            code: 'unsupported_media_type',
            message: 'A cookie-authenticated request body must be application/json.',
          },
        },
        { status: 415 },
      );
}

function csrfCheck(request: NextRequest, input: GateInput): 'ok' | 'cross-site' | 'not-json' {
  return csrfOutcome({
    credential: gateCredential(input),
    method: request.method,
    origin: request.headers.get('origin'),
    secFetchSite: request.headers.get('sec-fetch-site'),
    host: request.headers.get('x-forwarded-host') ?? request.headers.get('host'),
    contentType: request.headers.get('content-type'),
    hasBody:
      request.headers.has('transfer-encoding') ||
      Number(request.headers.get('content-length') ?? '0') > 0,
    surface: input.surface,
  });
}

/**
 * An allowed request: resolve the caller's organization, team, role and person, refuse
 * it when the role is below what the route needs (lib/access-policy.ts), and
 * forward it with the actor and the scope stamped. The stamps always overwrite,
 * so a client-sent copy of any of them never reaches a route.
 */
async function forward(
  request: NextRequest,
  input: GateInput,
  deviceTenant: DeviceTenant | null,
  refreshed: string[],
): Promise<NextResponse> {
  const csrf = csrfCheck(request, input);
  if (csrf !== 'ok') return csrfRefusal(csrf);

  const actor = gateActor(input);
  const level = requiredLevel(request.method, request.nextUrl.pathname, {
    publicPath: input.publicPath,
  });
  const cookies = [...refreshed];
  let scope: RequestScope | null;
  if (actor === 'session' && level !== 'public') {
    const m = await sessionMembership(request);
    // The user is signed in; the session store did not answer in time. A 503
    // says "retry", where a 401 or /signin would wrongly say "signed out".
    if (m.membership === 'error') return membershipUnavailable(request);
    if (m.membership === 'signed-out') {
      return render(request, gateOutcome({ ...input, probe: 'invalid' }));
    }
    cookies.push(...m.setCookie);
    scope = gateScope({ actor, membership: m.membership });
    if (!scope) {
      // A page goes back to sign-in, which clears the cookies of a removed member.
      if (input.surface === 'page') {
        return NextResponse.redirect(new URL('/signin?reason=signed-out', request.url));
      }
      return forbidden(request, 'Your account is not a member of any organization on this hub.');
    }
    if (m.membership?.twoFactorOwed) {
      const decision = twoFactorOwedDecision(request.method, request.nextUrl.pathname);
      if (decision === 'refuse') {
        return forbidden(
          request,
          'Your organization requires two-step sign-in. Set it up in My profile > Security first.',
        );
      }
      if (decision === 'as-member') scope = { ...scope, role: 'member' };
    }
  } else {
    scope = gateScope({ actor, device: deviceTenant, mcpGrant: mcpGrantTenantOf(request) }) ?? {
      organizationId: DEFAULT_ORGANIZATION_ID,
      teamId: DEFAULT_TEAM_ID,
      role: LEAST_PRIVILEGED_ROLE,
      userId: null,
    };
  }
  if (!roleAllows(scope.role, level)) {
    return forbidden(
      request,
      `This needs the ${getRoleDisplayName(level === 'public' ? 'member' : level)} role; you are ${getRoleDisplayName(scope.role)}.`,
    );
  }

  const headers = new Headers(request.headers);
  headers.set(ACTOR_HEADER, actor);
  stampScope(headers, scope);
  const res = NextResponse.next({ request: { headers } });
  // Carry the probe's refreshed session-data cookie back to the browser, so a
  // steady session costs one probe per cookie-cache window, not one per request.
  for (const c of cookies) res.headers.append('set-cookie', c);
  return res;
}

function render(request: NextRequest, outcome: GateOutcome): NextResponse {
  switch (outcome.kind) {
    case 'allow': {
      // Unreachable: the caller lets an allowed request through with `forward`.
      return apiUnauthorized();
    }
    case 'api-401':
      return apiUnauthorized(request);
    case 'signin-redirect':
      return NextResponse.redirect(
        new URL(signinRedirectPath(request.nextUrl.pathname, request.nextUrl.search), request.url),
      );
    case 'token-locked':
      return new NextResponse('AgentBox hub is locked. Open it with `agentbox hub`.', {
        status: 401,
        headers: { 'content-type': 'text/plain' },
      });
    case 'token-handshake': {
      // `?token=` matched: set the cookie once and redirect to the clean URL;
      // thereafter the cookie authorizes.
      const clean = request.nextUrl.clone();
      clean.searchParams.delete('token');
      const res = NextResponse.redirect(clean);
      res.cookies.set(HUB_TOKEN_COOKIE, process.env.AGENTBOX_HUB_TOKEN ?? '', {
        httpOnly: true,
        sameSite: 'lax',
        secure: false, // localhost is http
        path: '/',
        maxAge: 60 * 60 * 24 * 30,
      });
      return res;
    }
    case 'misconfigured': {
      const message =
        'AgentBox hub is misconfigured: BETTER_AUTH_SECRET is not set, so it cannot authenticate anyone. ' +
        'Redeploy with `agentbox hub update`, or set AGENTBOX_HUB_AUTH=off to serve deliberately without auth.';
      return isApiSurface(request.nextUrl.pathname)
        ? NextResponse.json({ error: { code: 'hub_misconfigured', message } }, { status: 503 })
        : new NextResponse(message, { status: 503, headers: { 'content-type': 'text/plain' } });
    }
    case 'probe':
      // Unreachable: the caller resolves `probe` before rendering. Fail closed.
      return apiUnauthorized();
  }
}

// Next 16 middleware. Gates the hub UI by mode. The matcher excludes every
// relay-owned prefix so that on vercel (where those paths are the app/[...path]
// catch-all) box→host comms and the bearer-gated /admin/* are never redirected to
// /signin. On the embedded server the relay already handles those before Next, so
// the exclusions are belt-and-suspenders there.
export async function proxy(request: NextRequest): Promise<NextResponse> {
  const input = readGateInput(request);

  // Crypto only — no I/O. Skipped entirely unless a cookie could decide the
  // request, so the headless Bearer path and the token profile pay nothing.
  if (
    input.mode === 'password' &&
    !input.publicPath &&
    !(input.surface === 'api' && (input.bearerApiKeyOk || input.deviceId))
  ) {
    input.evidence = await readCookieEvidence(request.headers, {
      secret: process.env.BETTER_AUTH_SECRET,
      secureCookies: cookieSecure(),
    });
  }

  let outcome = gateOutcome(input);
  let refreshed: string[] = [];
  if (outcome.kind === 'probe') {
    const probe = await probeSession(request);
    refreshed = probe.setCookie;
    outcome = gateOutcome({ ...input, probe: probe.result });
  }
  if (outcome.kind === 'allow') return forward(request, input, deviceTenantOf(request), refreshed);
  return render(request, outcome);
}

// Proxy always runs on the Node.js runtime in Next 16, so `getSessionCookie`
// and the auth-config env read work here directly.
export const config = {
  // `logo.svg` (the mark on the sign-in page + the favicon) must be excluded, or
  // a password-profile hub redirects the unauthenticated asset request to
  // /signin and the sign-in page renders a broken image. Same reasoning as
  // favicon.ico — public static assets are not gated.
  //
  // `invite/` is an invitation link: a signed-out person must reach it to set a
  // password. The page and its procedures take only the link's token as proof.
  //
  // `api/auth` staying excluded is now load-bearing for correctness, not just for
  // the sign-in page: `probeSession` calls `/api/auth/get-session`, and gating
  // that path would make the probe recurse into itself. The PROBE_HEADER guard
  // catches it, but only by denying.
  matcher: [
    '/((?!api/auth|api/oauth/|\\.well-known/|signin|invite/|healthz|admin|rpc|events|bridge|remote|_next/static|_next/image|favicon.ico|logo.svg).*)',
  ],
};
