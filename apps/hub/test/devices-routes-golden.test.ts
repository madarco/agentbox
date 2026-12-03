// Golden responses of the eight /api/v1/devices routes: status, body and error
// envelope for every success and error path, recorded from the hand-written
// routes before they moved onto the oRPC contract. The fixture is the proof the
// move changed nothing on the wire; regenerate it only on a deliberate change
// (`UPDATE_GOLDEN=1 pnpm vitest run test/devices-routes-golden.test.ts`).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDeviceService, createMemoryDeviceRepo } from '../app/(devices)/lib/devices';
import { dispatchDevices } from './_devices-dispatch';

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'devices-routes.golden.json',
);
const ID_A = '0123456789abcdef0123456789abcdef';
const ID_B = 'fedcba9876543210fedcba9876543210';
const ADMIN = 'admin-token-for-tests';

interface Call {
  method: string;
  path: string;
  actor?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

interface Recorded {
  call: string;
  status: number;
  body: unknown;
}

// Random secrets become stable placeholders, numbered in order of appearance so
// the fixture still shows which response handed out which value.
function normalizer() {
  const seen = new Map<string, string>();
  const name = (kind: string, v: string): string => {
    let n = seen.get(v);
    if (!n) {
      n = `<${kind}#${String([...seen.values()].filter((x) => x.startsWith(`<${kind}#`)).length + 1)}>`;
      seen.set(v, n);
    }
    return n;
  };
  const walk = (v: unknown, key = ''): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    }
    if (typeof v !== 'string') return v;
    if (key === 'deviceCode') return name('deviceCode', v);
    if (key === 'token') return name('token', v);
    if (key === 'userCode') return name('userCode', v);
    if (key === 'verificationPath') {
      return v.replace(/code=([A-Z0-9%-]+)/, (_m, c: string) => {
        return `code=${name('userCode', decodeURIComponent(c))}`;
      });
    }
    return v;
  };
  return {
    walk,
    rawOf: (placeholder: string) => [...seen].find(([, n]) => n === placeholder)?.[0],
  };
}

async function scenario(): Promise<Recorded[]> {
  const out: Recorded[] = [];
  const norm = normalizer();
  const send = async (label: string, c: Call): Promise<Record<string, unknown>> => {
    const headers = new Headers(c.headers);
    if (c.actor) headers.set('x-agentbox-actor', c.actor);
    // What proxy.ts stamps for the hub's one signed-in user today: its owner.
    if (c.actor === 'session') {
      headers.set('x-agentbox-organization', 'org_default');
      headers.set('x-agentbox-role', 'owner');
      headers.set('x-agentbox-user', 'user_owner');
    }
    let body: string | undefined;
    if (c.rawBody !== undefined) body = c.rawBody;
    else if (c.body !== undefined) body = JSON.stringify(c.body);
    if (body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    const req = new Request(`http://hub.test/api/v1${c.path}`, {
      method: c.method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    const res = await dispatchDevices(req);
    const text = await res.text();
    const parsed: unknown = text === '' ? null : JSON.parse(text);
    out.push({
      call: `${label}: ${c.method} ${c.path}`,
      status: res.status,
      body: norm.walk(parsed),
    });
    return (parsed ?? {}) as Record<string, unknown>;
  };

  // No device service (a local hub, or vercel): every route answers 503 first,
  // before any auth or body check.
  globalThis.__AGENTBOX_HUB_DEVICES = undefined;
  await send('unavailable', { method: 'GET', path: '/devices', actor: 'session' });
  await send('unavailable', { method: 'POST', path: '/devices/code', rawBody: 'nope' });
  await send('unavailable', { method: 'POST', path: '/devices/token', body: {} });
  await send('unavailable', { method: 'GET', path: '/devices/pending', actor: 'session' });
  await send('unavailable', { method: 'DELETE', path: '/devices/pending', actor: 'device:x' });
  await send('unavailable', { method: 'POST', path: '/devices/approve', actor: 'api-key' });
  await send('unavailable', { method: 'POST', path: '/devices/deny', actor: 'device:x' });
  await send('unavailable', {
    method: 'PATCH',
    path: `/devices/${ID_A}`,
    actor: 'device:x',
    body: { label: 1 },
  });
  await send('unavailable', { method: 'POST', path: `/devices/${ID_A}/revoke`, actor: 'open' });

  let t = 1_700_000_000_000;
  globalThis.__AGENTBOX_HUB_DEVICES = createDeviceService({
    repo: createMemoryDeviceRepo(),
    now: () => t,
  });

  // /devices/code: unauthenticated.
  await send('code bad json', { method: 'POST', path: '/devices/code', rawBody: '{not json' });
  await send('code empty body', { method: 'POST', path: '/devices/code', rawBody: '' });
  await send('code array body', { method: 'POST', path: '/devices/code', body: [1] });
  await send('code null body', { method: 'POST', path: '/devices/code', body: null });
  await send('code no deviceId', { method: 'POST', path: '/devices/code', body: { label: 'x' } });
  await send('code numeric deviceId', {
    method: 'POST',
    path: '/devices/code',
    body: { deviceId: 12345678, label: 'x' },
  });
  await send('code short deviceId', {
    method: 'POST',
    path: '/devices/code',
    body: { deviceId: 'abc', label: 'x' },
  });
  const a = await send('code ok', {
    method: 'POST',
    path: '/devices/code',
    body: { deviceId: ID_A, label: 'pc-a' },
    headers: { 'x-agentbox-source-ip': '10.0.0.1' },
  });
  // A non-string label falls back to the id's prefix, and extra keys are ignored.
  const b = await send('code label fallback', {
    method: 'POST',
    path: '/devices/code',
    body: { deviceId: ID_B, label: 42, extra: true, currentToken: 7 },
    headers: { 'x-agentbox-source-ip': '10.0.0.1' },
  });
  await send('code third from source', {
    method: 'POST',
    path: '/devices/code',
    body: { deviceId: 'aaaaaaaabbbbbbbb', label: 'pc-c' },
    headers: { 'x-agentbox-source-ip': '10.0.0.1' },
  });
  await send('code rate limited', {
    method: 'POST',
    path: '/devices/code',
    body: { deviceId: 'ccccccccdddddddd', label: 'pc-d' },
    headers: { 'x-agentbox-source-ip': '10.0.0.1' },
  });
  // Unknown content type: the old route parsed the body as JSON regardless.
  const d = await send('code text/plain', {
    method: 'POST',
    path: '/devices/code',
    rawBody: JSON.stringify({ deviceId: 'eeeeeeeeffffffff', label: 'pc-e' }),
    headers: { 'content-type': 'text/plain' },
  });

  // /devices/token: unauthenticated poll.
  await send('token no body', { method: 'POST', path: '/devices/token' });
  await send('token bad json', { method: 'POST', path: '/devices/token', rawBody: '{' });
  await send('token numeric', { method: 'POST', path: '/devices/token', body: { deviceCode: 5 } });
  await send('token empty', { method: 'POST', path: '/devices/token', body: { deviceCode: '' } });
  await send('token unknown', {
    method: 'POST',
    path: '/devices/token',
    body: { deviceCode: 'nope' },
  });
  await send('token pending', {
    method: 'POST',
    path: '/devices/token',
    body: { deviceCode: a.deviceCode },
  });

  // /devices/pending
  await send('pending list', { method: 'GET', path: '/devices/pending', actor: 'session' });
  await send('pending list as device', {
    method: 'GET',
    path: '/devices/pending',
    actor: 'device:x',
  });

  // /devices/approve
  await send('approve api-key alone', {
    method: 'POST',
    path: '/devices/approve',
    actor: 'api-key',
    body: { userCode: a.userCode },
  });
  await send('approve device', {
    method: 'POST',
    path: '/devices/approve',
    actor: `device:${ID_A}`,
    rawBody: 'garbage',
  });
  await send('approve no body', { method: 'POST', path: '/devices/approve', actor: 'session' });
  await send('approve numeric', {
    method: 'POST',
    path: '/devices/approve',
    actor: 'session',
    body: { userCode: 5 },
  });
  await send('approve unknown', {
    method: 'POST',
    path: '/devices/approve',
    actor: 'session',
    body: { userCode: 'ZZZZ-ZZZZ' },
  });
  await send('approve ok', {
    method: 'POST',
    path: '/devices/approve',
    actor: 'session',
    body: { userCode: a.userCode },
  });
  await send('approve twice', {
    method: 'POST',
    path: '/devices/approve',
    actor: 'session',
    body: { userCode: a.userCode },
  });
  process.env.AGENTBOX_RELAY_ADMIN_TOKEN = ADMIN;
  await send('approve api-key + admin token', {
    method: 'POST',
    path: '/devices/approve',
    actor: 'api-key',
    body: { userCode: String(d.userCode).toLowerCase().replace('-', '') },
    headers: { 'x-agentbox-admin-token': ADMIN },
  });
  await send('approve api-key + wrong admin token', {
    method: 'POST',
    path: '/devices/approve',
    actor: 'api-key',
    body: { userCode: b.userCode },
    headers: { 'x-agentbox-admin-token': 'wrong' },
  });

  // /devices/deny
  await send('deny device', {
    method: 'POST',
    path: '/devices/deny',
    actor: 'device:x',
    body: { userCode: b.userCode },
  });
  await send('deny no code', {
    method: 'POST',
    path: '/devices/deny',
    actor: 'session',
    body: {},
  });
  await send('deny unknown', {
    method: 'POST',
    path: '/devices/deny',
    actor: 'session',
    body: { userCode: 'ZZZZ-ZZZZ' },
  });
  await send('deny ok', {
    method: 'POST',
    path: '/devices/deny',
    actor: 'session',
    body: { userCode: b.userCode },
  });

  // The polls end.
  await send('token approved', {
    method: 'POST',
    path: '/devices/token',
    body: { deviceCode: a.deviceCode },
  });
  await send('token claimed twice', {
    method: 'POST',
    path: '/devices/token',
    body: { deviceCode: a.deviceCode },
  });
  await send('token denied', {
    method: 'POST',
    path: '/devices/token',
    body: { deviceCode: b.deviceCode },
  });
  await send('token approved by key', {
    method: 'POST',
    path: '/devices/token',
    body: { deviceCode: d.deviceCode },
  });
  const late = await send('code to expire', {
    method: 'POST',
    path: '/devices/code',
    body: { deviceId: '1111111122222222', label: 'late' },
  });
  t += 11 * 60_000;
  await send('token expired', {
    method: 'POST',
    path: '/devices/token',
    body: { deviceCode: late.deviceCode },
  });

  // DELETE /devices/pending
  await send('code for clear', {
    method: 'POST',
    path: '/devices/code',
    body: { deviceId: '3333333344444444', label: 'flood' },
  });
  await send('clear as device', { method: 'DELETE', path: '/devices/pending', actor: 'device:x' });
  await send('clear as api-key', { method: 'DELETE', path: '/devices/pending', actor: 'api-key' });
  await send('clear ok', { method: 'DELETE', path: '/devices/pending', actor: 'session' });

  // GET /devices
  t += 60_000;
  await send('list as session', { method: 'GET', path: '/devices', actor: 'session' });
  await send('list as device', { method: 'GET', path: '/devices', actor: `device:${ID_A}` });
  await send('list as anonymous', { method: 'GET', path: '/devices' });

  // PATCH /devices/:id
  await send('rename other as device', {
    method: 'PATCH',
    path: '/devices/eeeeeeeeffffffff',
    actor: `device:${ID_A}`,
    body: { label: 'x' },
  });
  await send('rename unknown', {
    method: 'PATCH',
    path: '/devices/nope',
    actor: 'session',
    body: { label: 'x' },
  });
  await send('rename no body', { method: 'PATCH', path: `/devices/${ID_A}`, actor: 'session' });
  await send('rename blank', {
    method: 'PATCH',
    path: `/devices/${ID_A}`,
    actor: 'session',
    body: { label: '  ' },
  });
  await send('rename numeric', {
    method: 'PATCH',
    path: `/devices/${ID_A}`,
    actor: `device:${ID_A}`,
    body: { label: 3 },
  });
  await send('rename self', {
    method: 'PATCH',
    path: `/devices/${ID_A}`,
    actor: `device:${ID_A}`,
    body: { label: 'my laptop' },
  });
  await send('rename encoded id', {
    method: 'PATCH',
    path: '/devices/a%20b',
    actor: 'session',
    body: { label: 'x' },
  });

  // POST /devices/:id/revoke
  await send('revoke other as device', {
    method: 'POST',
    path: '/devices/eeeeeeeeffffffff/revoke',
    actor: `device:${ID_A}`,
  });
  await send('revoke unknown', { method: 'POST', path: '/devices/nope/revoke', actor: 'session' });
  await send('revoke as api-key alone', {
    method: 'POST',
    path: `/devices/${ID_A}/revoke`,
    actor: 'api-key',
  });
  await send('revoke self', {
    method: 'POST',
    path: `/devices/${ID_A}/revoke`,
    actor: `device:${ID_A}`,
  });
  await send('revoke again', { method: 'POST', path: `/devices/${ID_A}/revoke`, actor: 'session' });
  await send('list after revoke', { method: 'GET', path: '/devices', actor: 'session' });
  return out;
}

describe('/api/v1/devices golden responses', () => {
  beforeEach(() => {
    delete process.env.AGENTBOX_RELAY_ADMIN_TOKEN;
  });
  afterEach(() => {
    globalThis.__AGENTBOX_HUB_DEVICES = undefined;
    delete process.env.AGENTBOX_RELAY_ADMIN_TOKEN;
  });

  it('answer exactly what the recorded fixture says', async () => {
    const got = await scenario();
    if (process.env.UPDATE_GOLDEN === '1') {
      writeFileSync(FIXTURE, JSON.stringify(got, null, 2) + '\n');
    }
    const want = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Recorded[];
    expect(got).toEqual(want);
    // Key order too: clients compare raw bodies, and zod emits keys in schema order.
    expect(JSON.stringify(got)).toBe(JSON.stringify(want));
  });
});
