import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CODE_TTL_MS,
  DEVICE_TOKEN_PREFIX,
  MAX_PENDING,
  MAX_PENDING_PER_SOURCE,
  createDeviceService,
  createMemoryDeviceRepo,
  hashDeviceToken,
  normalizeUserCode,
} from '../app/(devices)/lib/devices';
import { openSqliteDeviceRepo } from '../lib/devices-sqlite';
import { DEFAULT_TENANT_SCOPE } from '@agentbox/core';
import { canApproveDevices, canManageDevice, type MemberRole } from '../lib/permissions';
import { parseActor, type RequestActor } from '../lib/request-actor';

const as = (actor: RequestActor, role: MemberRole = 'owner', userId: string | null = null) => ({
  actor,
  role,
  userId,
});

const ID = '0123456789abcdef0123456789abcdef';

function setup() {
  let t = 1_700_000_000_000;
  const repo = createMemoryDeviceRepo();
  const svc = createDeviceService({ repo, now: () => t });
  return { svc, repo, advance: (ms: number) => (t += ms) };
}

function enroll(svc: ReturnType<typeof setup>['svc'], id = ID, label = 'pc-a') {
  const started = svc.startCode({ deviceId: id, label });
  if (!started.ok) throw new Error(started.message);
  const approved = svc.approve(started.userCode);
  if (!approved.ok) throw new Error(approved.error);
  const claimed = svc.claim(started.deviceCode);
  if (claimed.status !== 'approved') throw new Error(claimed.status);
  return claimed.token;
}

describe('device enrollment', () => {
  it('hands the token out only after approval, and only once', () => {
    const { svc } = setup();
    const s = svc.startCode({ deviceId: ID, label: 'pc-a' });
    expect(s.ok).toBe(true);
    if (!s.ok) return;
    expect(s.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(svc.claim(s.deviceCode)).toEqual({ status: 'authorization_pending' });
    expect(svc.listPending().map((p) => p.userCode)).toEqual([s.userCode]);

    expect(svc.approve(s.userCode.toLowerCase().replace('-', ''))).toMatchObject({ ok: true });
    const first = svc.claim(s.deviceCode);
    expect(first.status).toBe('approved');
    if (first.status !== 'approved') return;
    expect(first.token.startsWith(DEVICE_TOKEN_PREFIX)).toBe(true);
    expect(first.device).toMatchObject({ id: ID, label: 'pc-a', revokedAt: null, userId: null });
    // A second poll on the same code gets nothing.
    expect(svc.claim(s.deviceCode)).toEqual({ status: 'expired_token' });
    expect(svc.listPending()).toEqual([]);
  });

  it('a denied code ends the poll with access_denied', () => {
    const { svc } = setup();
    const s = svc.startCode({ deviceId: ID, label: 'x' });
    if (!s.ok) throw new Error('start');
    expect(svc.deny(s.userCode)).toBe(true);
    expect(svc.claim(s.deviceCode)).toEqual({ status: 'access_denied' });
    expect(svc.list()).toEqual([]);
  });

  it('codes expire', () => {
    const { svc, advance } = setup();
    const s = svc.startCode({ deviceId: ID, label: 'x' });
    if (!s.ok) throw new Error('start');
    advance(CODE_TTL_MS + 1);
    expect(svc.approve(s.userCode)).toMatchObject({ ok: false });
    expect(svc.claim(s.deviceCode)).toEqual({ status: 'expired_token' });
  });

  it('bounds the codes an unauthenticated caller can open', () => {
    const { svc } = setup();
    for (let i = 0; i < MAX_PENDING; i++) {
      expect(
        svc.startCode({
          deviceId: `${ID.slice(0, 30)}${String(i).padStart(2, '0')}`,
          label: 'x',
          sourceIp: `10.0.0.${String(i)}`,
        }).ok,
      ).toBe(true);
    }
    expect(svc.startCode({ deviceId: ID, label: 'x', sourceIp: '10.9.9.9' })).toMatchObject({
      ok: false,
      code: 'rate_limited',
    });
  });

  it('rejects a deviceId that is not a machine id, and cleans the label', () => {
    const { svc } = setup();
    expect(svc.startCode({ deviceId: '../etc', label: 'x' })).toMatchObject({ ok: false });
    expect(svc.startCode({ deviceId: 42, label: 'x' })).toMatchObject({ ok: false });
    const s = svc.startCode({ deviceId: ID, label: 'evil\u001b[31mname' });
    expect(s.ok && svc.listPending()[0]!.label).toBe('evil[31mname');
  });

  it('normalizes typed codes', () => {
    expect(normalizeUserCode('abcd efgh')).toBe('ABCD-EFGH');
    expect(normalizeUserCode('ABCD-EFGH')).toBe('ABCD-EFGH');
  });
});

describe('device tokens', () => {
  it('verify, store only a hash, and touch lastSeen', () => {
    const { svc, repo } = setup();
    const token = enroll(svc);
    expect(svc.verifyToken(token)?.id).toBe(ID);
    expect(repo.findByTokenHash(hashDeviceToken(token))?.id).toBe(ID);
    expect(repo.get(ID)?.lastSeenAt).not.toBeNull();
    expect(svc.verifyToken('abdev_wrong')).toBeNull();
    expect(svc.verifyToken('not-a-device-token')).toBeNull();
  });

  it('revocation is immediate, idempotent, and notifies listeners once', () => {
    const { svc } = setup();
    const token = enroll(svc);
    const seen: string[] = [];
    svc.onRevoked((id) => seen.push(id));
    expect(svc.revoke(ID)).toBe(true);
    expect(svc.verifyToken(token)).toBeNull();
    expect(svc.revoke(ID)).toBe(true);
    expect(seen).toEqual([ID]);
    expect(svc.revoke('ffffffffffffffffffffffffffffffff')).toBe(false);
    expect(svc.list()[0]!.revokedAt).not.toBeNull();
  });

  it('re-enrolling a device replaces its token and closes what the old one holds open', () => {
    const { svc } = setup();
    const old = enroll(svc);
    const seen: string[] = [];
    svc.onRevoked((id) => seen.push(id));
    const s = svc.startCode({ deviceId: ID, label: 'pc-a' });
    if (!s.ok) throw new Error('start');
    expect(svc.listPending()[0]!.reenroll).toBe(true);
    svc.approve(s.userCode);
    const claimed = svc.claim(s.deviceCode);
    expect(claimed.status).toBe('approved');
    expect(svc.verifyToken(old)).toBeNull();
    expect(seen).toEqual([ID]);
  });

  it('a revoked device can be enrolled again', () => {
    const { svc } = setup();
    enroll(svc);
    svc.revoke(ID);
    const token = enroll(svc);
    expect(svc.verifyToken(token)?.revokedAt).toBeNull();
    expect(svc.list()).toHaveLength(1);
  });

  it('renames', () => {
    const { svc } = setup();
    enroll(svc);
    expect(svc.rename(ID, '  laptop  ')).toEqual({ ok: true });
    expect(svc.list()[0]!.label).toBe('laptop');
    expect(svc.rename(ID, '   ')).toMatchObject({ ok: false });
    expect(svc.rename('nope-nope-nope', 'x')).toMatchObject({ ok: false });
  });
});

describe('sqlite device repo', () => {
  it('round-trips enroll / verify / revoke', async () => {
    const repo = await openSqliteDeviceRepo(':memory:');
    const svc = createDeviceService({ repo });
    const token = enroll(svc);
    expect(svc.verifyToken(token)?.label).toBe('pc-a');
    expect(repo.list()).toHaveLength(1);
    expect(repo.revoke(ID, Date.now())).toBe('revoked');
    expect(repo.revoke(ID, Date.now())).toBe('already');
    expect(repo.revoke('missing-device-id', Date.now())).toBe('missing');
    expect(svc.verifyToken(token)).toBeNull();
    const again = enroll(svc);
    expect(svc.verifyToken(again)?.id).toBe(ID);
  });

  it('stores the approver organization, and gives a device from before the default', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'devices-'));
    const path = join(dir, 'devices.db');
    const { DatabaseSync } = await import('node:sqlite');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE devices (id TEXT PRIMARY KEY, label TEXT NOT NULL, token_hash TEXT UNIQUE,
      created_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER, user_id TEXT)`);
    old
      .prepare('INSERT INTO devices (id, label, token_hash, created_at) VALUES (?, ?, ?, ?)')
      .run('legacy-device-1', 'old', hashDeviceToken('abdev_legacy'), 1);
    old.close();

    const repo = await openSqliteDeviceRepo(path);
    const svc = createDeviceService({ repo });
    expect(svc.verifyToken('abdev_legacy')).toMatchObject({
      organizationId: 'org_default',
      teamId: 'team_default',
    });

    const c = svc.startCode({ deviceId: ID, label: 'pc-a' });
    if (!c.ok) throw new Error('start');
    svc.approve(c.userCode, { organizationId: 'org_other', teamId: null });
    const res = svc.claim(c.deviceCode);
    if (res.status !== 'approved') throw new Error(res.status);
    expect(svc.verifyToken(res.token)).toMatchObject({ organizationId: 'org_other', teamId: null });
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('request actor', () => {
  it('parses the gate stamp and refuses anything unknown', () => {
    expect(parseActor(`device:${ID}`)).toEqual({ kind: 'device', deviceId: ID });
    expect(parseActor('api-key')).toEqual({ kind: 'api-key' });
    expect(parseActor('device:')).toEqual({ kind: 'anonymous' });
    expect(parseActor('root')).toEqual({ kind: 'anonymous' });
    expect(parseActor(null)).toEqual({ kind: 'anonymous' });
  });

  it('a device can never approve another device', () => {
    expect(canApproveDevices(as({ kind: 'device', deviceId: ID }))).toBe(false);
    expect(canApproveDevices(as({ kind: 'anonymous' }))).toBe(false);
    expect(canApproveDevices(as({ kind: 'hub-token' }))).toBe(false);
    expect(canApproveDevices(as({ kind: 'session' }))).toBe(true);
    // Every signed-in member enrolls their own computers.
    expect(canApproveDevices(as({ kind: 'session' }, 'admin'))).toBe(true);
    expect(canApproveDevices(as({ kind: 'session' }, 'member'))).toBe(true);
    // The API key alone can't mint a device token (an elevated credential).
    expect(canApproveDevices(as({ kind: 'api-key' }))).toBe(false);
    expect(canApproveDevices(as({ kind: 'api-key' }), { adminToken: true })).toBe(true);
    expect(canApproveDevices(as({ kind: 'device', deviceId: ID }), { adminToken: true })).toBe(
      false,
    );
  });
});

describe('review fixes', () => {
  it('a device may revoke or rename only itself, a member their own; the owner any', () => {
    const self = { id: ID, userId: 'user_b' };
    const other = { id: 'ffffffffffffffffffffffffffffffff', userId: 'user_b' };
    const owners = { id: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', userId: 'user_a' };
    expect(canManageDevice(as({ kind: 'device', deviceId: ID }), self)).toBe(true);
    // Not even a sibling of the same person: a stolen laptop can't lock the others out.
    expect(canManageDevice(as({ kind: 'device', deviceId: ID }), other)).toBe(false);
    expect(canManageDevice(as({ kind: 'session' }), owners)).toBe(true);
    expect(canManageDevice(as({ kind: 'session' }, 'admin', 'user_b'), owners)).toBe(false);
    expect(canManageDevice(as({ kind: 'session' }, 'member', 'user_b'), other)).toBe(true);
    expect(canManageDevice(as({ kind: 'session' }, 'member', 'user_b'), owners)).toBe(false);
    expect(canManageDevice(as({ kind: 'session' }, 'member'), { id: ID, userId: null })).toBe(
      false,
    );
    expect(canManageDevice(as({ kind: 'api-key' }), other)).toBe(false);
    expect(canManageDevice(as({ kind: 'api-key' }), other, { adminToken: true })).toBe(true);
    expect(canManageDevice(as({ kind: 'anonymous' }), other)).toBe(false);
  });

  it('a re-login with the current token is proven; a bare claim to the id is not', () => {
    const { svc } = setup();
    const token = enroll(svc);
    svc.startCode({ deviceId: ID, label: 'pc-a', currentToken: token });
    expect(svc.listPending()[0]).toMatchObject({ reenroll: true, proven: true });
    svc.startCode({ deviceId: ID, label: 'pc-a', currentToken: 'abdev_forged' });
    // An unproven code from elsewhere does NOT supersede the real PC's code.
    expect(svc.listPending()).toHaveLength(2);
    expect(svc.listPending().map((p) => p.proven)).toEqual([true, false]);
  });

  it('approving closes the old token streams even if the device enrolled after the code opened', () => {
    const { svc, repo } = setup();
    const c = svc.startCode({ deviceId: ID, label: 'a' });
    if (!c.ok) throw new Error('start');
    // Enrolled behind the code's back (the code still says reenroll=false).
    repo.enroll({
      id: ID,
      label: 'a',
      tokenHash: hashDeviceToken('abdev_old'),
      now: 1,
      tenant: DEFAULT_TENANT_SCOPE,
      userId: null,
    });
    const seen: string[] = [];
    svc.onRevoked((id) => seen.push(id));
    svc.approve(c.userCode);
    // Nothing changes until the PC collects the token...
    expect(seen).toEqual([]);
    expect(svc.verifyToken('abdev_old')?.id).toBe(ID);
    // ...then the old token stops matching and its streams are closed.
    expect(svc.claim(c.deviceCode).status).toBe('approved');
    expect(seen).toEqual([ID]);
    expect(svc.verifyToken('abdev_old')).toBeNull();
  });

  it('denied codes do not hold the cap', () => {
    const { svc } = setup();
    const codes: string[] = [];
    for (let i = 0; i < MAX_PENDING; i++) {
      const r = svc.startCode({
        deviceId: `${ID.slice(0, 30)}${String(i).padStart(2, '0')}`,
        label: 'x',
        sourceIp: `10.0.1.${String(i)}`,
      });
      if (r.ok) codes.push(r.userCode);
    }
    expect(svc.startCode({ deviceId: ID, label: 'x', sourceIp: '10.9.9.9' }).ok).toBe(false);
    svc.deny(codes[0]!);
    expect(svc.startCode({ deviceId: ID, label: 'x', sourceIp: '10.9.9.9' }).ok).toBe(true);
  });
});

describe('independent review fixes', () => {
  it('#1 an unauthenticated request cannot knock the real PC code out of the list', () => {
    const { svc } = setup();
    const real = svc.startCode({ deviceId: ID, label: 'pc-a', sourceIp: '198.51.100.1' });
    const evil = svc.startCode({ deviceId: ID, label: 'pc-a', sourceIp: '203.0.113.9' });
    if (!real.ok || !evil.ok) throw new Error('start');
    expect(svc.claim(real.deviceCode)).toEqual({ status: 'authorization_pending' });
    expect(svc.listPending().map((p) => p.sourceIp)).toEqual(['198.51.100.1', '203.0.113.9']);
    // The same PC re-running `hub login` from the same address does supersede.
    const again = svc.startCode({ deviceId: ID, label: 'pc-a', sourceIp: '198.51.100.1' });
    if (!again.ok) throw new Error('start');
    expect(svc.claim(real.deviceCode)).toEqual({ status: 'expired_token' });
    expect(svc.listPending()).toHaveLength(2);
  });

  it("#2 one source cannot use up everyone else's codes; the owner can clear the list", () => {
    const { svc } = setup();
    const id = (i: number) => `${ID.slice(0, 30)}${String(i).padStart(2, '0')}`;
    for (let i = 0; i < MAX_PENDING_PER_SOURCE; i++) {
      expect(svc.startCode({ deviceId: id(i), label: 'x', sourceIp: '203.0.113.9' }).ok).toBe(true);
    }
    expect(svc.startCode({ deviceId: id(9), label: 'x', sourceIp: '203.0.113.9' })).toMatchObject({
      ok: false,
      code: 'rate_limited',
    });
    const mine = svc.startCode({ deviceId: ID, label: 'pc-a', sourceIp: '198.51.100.1' });
    expect(mine.ok).toBe(true);
    expect(svc.clearPending()).toBe(MAX_PENDING_PER_SOURCE + 1);
    expect(svc.listPending()).toEqual([]);
    if (mine.ok) expect(svc.claim(mine.deviceCode)).toEqual({ status: 'access_denied' });
  });

  it('#8 a re-enroll whose handout is never collected leaves the old token working', () => {
    const { svc } = setup();
    const old = enroll(svc);
    const c = svc.startCode({ deviceId: ID, label: 'pc-a', currentToken: old });
    if (!c.ok) throw new Error('start');
    expect(svc.approve(c.userCode)).toMatchObject({ ok: true, device: { id: ID } });
    // The CLI died before polling: the code expires, the old token still works.
    expect(svc.verifyToken(old)?.id).toBe(ID);
  });
});

describe('devices belong to an organization', () => {
  const OTHER = { organizationId: 'org_other', teamId: null };

  it('will not re-enroll another organization device into the approver one', () => {
    const { svc } = setup();
    const c1 = svc.startCode({ deviceId: ID, label: 'pc-a' });
    if (!c1.ok) throw new Error('start');
    svc.approve(c1.userCode, OTHER);
    svc.claim(c1.deviceCode);
    const c2 = svc.startCode({ deviceId: ID, label: 'pc-a' });
    if (!c2.ok) throw new Error('start');
    expect(svc.approve(c2.userCode)).toEqual({
      ok: false,
      code: 'not_found',
      error: 'no pending code matches',
    });
    expect(svc.approve(c2.userCode, OTHER).ok).toBe(true);
  });

  it('lists, renames and revokes only the caller organization devices', async () => {
    const { svc } = setup();
    const c = svc.startCode({ deviceId: ID, label: 'pc-a' });
    if (!c.ok) throw new Error('start');
    svc.approve(c.userCode, OTHER);
    svc.claim(c.deviceCode);
    globalThis.__AGENTBOX_HUB_DEVICES = svc;
    const { dispatchDevices } = await import('./_devices-dispatch');
    const call = (method: string, path: string, org: string, body?: unknown) =>
      dispatchDevices(
        new Request(`http://hub.test/api/v1${path}`, {
          method,
          headers: {
            'content-type': 'application/json',
            'x-agentbox-actor': 'session',
            'x-agentbox-organization': org,
            'x-agentbox-role': 'owner',
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    try {
      const mine = (await (await call('GET', '/devices', 'org_other')).json()) as {
        devices: unknown[];
      };
      expect(mine.devices).toHaveLength(1);
      const theirs = (await (await call('GET', '/devices', 'org_default')).json()) as {
        devices: unknown[];
      };
      expect(theirs.devices).toHaveLength(0);
      expect((await call('PATCH', `/devices/${ID}`, 'org_default', { label: 'x' })).status).toBe(
        404,
      );
      expect((await call('POST', `/devices/${ID}/revoke`, 'org_default')).status).toBe(404);
      expect((await call('POST', `/devices/${ID}/revoke`, 'org_other')).status).toBe(200);
    } finally {
      delete globalThis.__AGENTBOX_HUB_DEVICES;
    }
  });
});
