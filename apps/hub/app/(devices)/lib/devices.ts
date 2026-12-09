// Devices: the PCs enrolled on this hub, each with its own revocable token
// (multi-PC Phase 1b). A device's id is the PC's `getMachineId()` — never a
// second identity — and its label is the hostname it reported.
//
// Enrollment is a device-code flow: the CLI asks for a code, the owner approves
// it in the web UI, the CLI's poll receives the token once. Pending codes live in
// memory only (a hub restart drops them and the CLI says to re-run `hub login`);
// approved devices live in the repo, with the token stored as a sha256 hash.
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { DEFAULT_TENANT_SCOPE, type TenantScope } from '@agentbox/core';
import type { MemberRole } from '@/lib/permissions';

export interface DeviceRecord {
  /** The PC's machine id (`~/.agentbox/machine-id`). */
  id: string;
  label: string;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
  /**
   * The person the device belongs to: whoever approved it. Null only for a
   * device enrolled before devices had owners on a hub with no owner to give it to.
   */
  userId: string | null;
  /**
   * The owner was assigned by the one-time upgrade on a hub with several owners,
   * so it may be the wrong one; an owner confirms it on the Devices page.
   */
  ownerUnconfirmed?: boolean;
  /** The organization and team of whoever approved it; the default for devices enrolled before. */
  organizationId: string;
  teamId: string | null;
}

/** Storage for approved devices. `apps/hub/lib/devices-sqlite.ts` in production. */
export interface DeviceRepo {
  get(id: string): DeviceRecord | null;
  list(): DeviceRecord[];
  findByTokenHash(hash: string): DeviceRecord | null;
  /** Insert, or re-enroll an existing id: new token, label, `revokedAt` cleared. */
  enroll(rec: {
    id: string;
    label: string;
    tokenHash: string;
    now: number;
    tenant: TenantScope;
    userId: string | null;
  }): DeviceRecord;
  setLabel(id: string, label: string): boolean;
  /** Sets `revokedAt` and drops the token hash, so the old token can never match again. */
  revoke(id: string, now: number): 'revoked' | 'already' | 'missing';
  touch(id: string, now: number): void;
  /** Clears `ownerUnconfirmed`. False when no such device exists. */
  confirmOwner(id: string): boolean;
  /**
   * The one-time upgrade: every device with no owner gets its organization's
   * entry in `owners` (marked unconfirmed when the entry says so); an
   * organization with no entry keeps its devices ownerless. Done for good (a
   * marker row) once no device is left without an owner. Answers how many rows
   * it changed, or null when it had already run.
   */
  backfillOwners(
    owners: ReadonlyMap<string, { userId: string; unconfirmed: boolean }>,
  ): number | null;
}

export interface PendingCode {
  userCode: string;
  deviceId: string;
  label: string;
  createdAt: number;
  expiresAt: number;
  /** True when approving would replace the token of an already-enrolled device. */
  reenroll: boolean;
  /**
   * The request carried that device's current token, so it comes from the
   * enrolled computer itself. A re-enroll without it is only a claim to the id —
   * the page warns the owner before they hand that computer's identity away.
   */
  proven: boolean;
  /**
   * Where the request came from (the socket peer, or Caddy's X-Forwarded-For on
   * a deployed box), so the owner can tell their own computer's code from one
   * somebody else opened. Empty when unknown.
   */
  sourceIp: string;
}

export type ClaimResult =
  | { status: 'approved'; token: string; device: DeviceRecord }
  | { status: 'authorization_pending' | 'access_denied' | 'expired_token' };

export type StartCodeResult =
  | {
      ok: true;
      deviceCode: string;
      userCode: string;
      expiresIn: number;
      interval: number;
    }
  | { ok: false; code: 'invalid_request' | 'rate_limited'; message: string };

/** Who approves a code: the device will belong to them. */
export interface DeviceApprover {
  userId: string;
  /** Their role in the device's organization now; the device acts with it. */
  role: MemberRole;
}

export type ApproveResult =
  | { ok: true; device: DeviceRecord }
  | { ok: false; code: 'not_found' | 'conflict'; error: string };

export interface DeviceService {
  startCode(input: {
    deviceId: unknown;
    label: unknown;
    currentToken?: unknown;
    sourceIp?: string;
  }): StartCodeResult;
  claim(deviceCode: string): ClaimResult;
  listPending(): PendingCode[];
  /**
   * `tenant` is the approver's: the device acts in that organization from then
   * on. `owner` is the person it will belong to (none: a device without a person,
   * acting as an admin as every device did before owners). A computer another
   * person still holds is refused until that device is revoked.
   */
  approve(userCode: string, tenant?: TenantScope, owner?: DeviceApprover | null): ApproveResult;
  deny(userCode: string): boolean;
  /** Deny every waiting code at once (the owner's way out of a flood). Returns how many. */
  clearPending(): number;
  list(): DeviceRecord[];
  rename(id: string, label: unknown): { ok: true } | { ok: false; error: string };
  /** Idempotent: false only when no such device exists. */
  revoke(id: string): boolean;
  /** Revoke every enrolled device of `userId` in that organization. Returns their ids. */
  revokeUser(userId: string, organizationId: string): string[];
  /** Clears the upgrade's "check owner" mark. False when no such device exists. */
  confirmOwner(id: string): boolean;
  /**
   * The device a token belongs to, or null (unknown, revoked, malformed, or its
   * owner is no longer a member of its organization). Sync and cheap.
   */
  verifyToken(token: string): DeviceRecord | null;
  /**
   * The role a device acts with: its owner's current role in its organization,
   * null when the owner has none (the device is refused). A device with no owner
   * acts as an admin.
   */
  roleOf(device: DeviceRecord): MemberRole | null;
  /** A person's current role in an organization, as recorded here (null: not a member). */
  memberRole(userId: string, organizationId: string): MemberRole | null;
  /** Record a person's current role in an organization (null: not a member). */
  setOwnerRole(userId: string, organizationId: string, role: MemberRole | null): void;
  /**
   * Replace every recorded role at once (the periodic reload from the auth
   * database). `generation` is {@link ownerRolesGeneration} read before the
   * reload's query: when a role was recorded since, the reload may predate it
   * and is dropped.
   */
  replaceOwnerRoles(
    entries: Iterable<{ userId: string; organizationId: string; role: MemberRole }>,
    generation: number,
  ): boolean;
  ownerRolesGeneration(): number;
  /** Called with the device id the moment it is revoked. Returns an unsubscribe. */
  onRevoked(listener: (deviceId: string) => void): () => void;
}

export const DEVICE_TOKEN_PREFIX = 'abdev_';
export const CODE_TTL_MS = 10 * 60_000;
export const POLL_INTERVAL_S = 3;
/**
 * Unauthenticated callers can open codes, so the set is bounded: per source
 * address first (one host cannot crowd out everyone else's `hub login`), and
 * overall as a backstop. The owner can also clear the list.
 */
export const MAX_PENDING = 50;
export const MAX_PENDING_PER_SOURCE = 3;
/** `lastSeenAt` is written at most this often per device. */
const TOUCH_EVERY_MS = 60_000;
// No vowels or look-alikes (0/O, 1/I/L), so a code can be read aloud and never spells a word.
const USER_CODE_ALPHABET = 'BCDFGHJKMNPQRSTVWXZ23456789';
const DEVICE_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_LABEL = 64;

export function hashDeviceToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Trim, drop control characters, cap the length. Empty -> null. */
export function cleanLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_LABEL);
  return s.length > 0 ? s : null;
}

/** `XXXX-XXXX`, case- and dash-insensitive on input. */
export function normalizeUserCode(raw: string): string {
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : s;
}

function mintUserCode(): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

interface PendingEntry extends PendingCode {
  deviceCode: string;
  state:
    | 'pending'
    | 'denied'
    | { approved: { token: string; tenant: TenantScope; userId: string | null } };
}

export function createDeviceService(deps: { repo: DeviceRepo; now?: () => number }): DeviceService {
  const { repo } = deps;
  const now = deps.now ?? Date.now;
  const pending = new Map<string, PendingEntry>(); // by deviceCode
  const listeners = new Set<(deviceId: string) => void>();
  const lastTouched = new Map<string, number>();
  // A person's role per organization, keyed `organizationId\0userId`. Kept here
  // because the token check is synchronous; the IAM procedures and a periodic
  // reload (server.ts) keep it current.
  let ownerRoles = new Map<string, MemberRole>();
  let generation = 0;
  const roleKey = (organizationId: string, userId: string): string =>
    `${organizationId}\0${userId}`;
  const roleOf = (d: DeviceRecord): MemberRole | null =>
    d.userId === null ? 'admin' : (ownerRoles.get(roleKey(d.organizationId, d.userId)) ?? null);
  const notifyRevoked = (id: string): void => {
    for (const l of listeners) l(id);
  };

  const sweep = (): void => {
    const t = now();
    for (const [k, e] of pending) if (e.expiresAt <= t) pending.delete(k);
  };
  const proven = (deviceId: string, currentToken: unknown): boolean => {
    if (typeof currentToken !== 'string' || !currentToken.startsWith(DEVICE_TOKEN_PREFIX)) {
      return false;
    }
    const d = repo.findByTokenHash(hashDeviceToken(currentToken));
    return d !== null && d.revokedAt === null && d.id === deviceId;
  };
  const byUserCode = (userCode: string): PendingEntry | undefined => {
    const want = normalizeUserCode(userCode);
    for (const e of pending.values()) if (e.userCode === want) return e;
    return undefined;
  };

  return {
    startCode(input) {
      const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
      if (!DEVICE_ID_RE.test(deviceId)) {
        return { ok: false, code: 'invalid_request', message: 'deviceId must be the machine id' };
      }
      const label = cleanLabel(input.label) ?? deviceId.slice(0, 8);
      const sourceIp = (input.sourceIp ?? '').trim();
      const isProven = proven(deviceId, input.currentToken);
      sweep();
      // A new code supersedes the same machine's older waiting one only when it
      // provably comes from that machine (its current token, or the same source
      // address). Otherwise anyone who knows a machine id could knock the real
      // PC's waiting code out and slip their own in under it.
      for (const [k, e] of pending) {
        if (e.state !== 'pending' || e.deviceId !== deviceId) continue;
        if (isProven || (sourceIp !== '' && e.sourceIp === sourceIp)) pending.delete(k);
      }
      // Only codes still waiting count: denied and approved-unclaimed ones sit
      // in the map until their poll or expiry, but must not block new logins.
      const waiting = [...pending.values()].filter((e) => e.state === 'pending');
      const fromSource = waiting.filter((e) => e.sourceIp === sourceIp).length;
      if (fromSource >= MAX_PENDING_PER_SOURCE || waiting.length >= MAX_PENDING) {
        return {
          ok: false,
          code: 'rate_limited',
          message:
            'too many enrollment codes are waiting; approve or deny some (or clear them on the Devices page), or retry later',
        };
      }
      let userCode = mintUserCode();
      while (byUserCode(userCode)) userCode = mintUserCode();
      const deviceCode = randomBytes(32).toString('base64url');
      const t = now();
      pending.set(deviceCode, {
        deviceCode,
        userCode,
        deviceId,
        label,
        createdAt: t,
        expiresAt: t + CODE_TTL_MS,
        reenroll: repo.get(deviceId) !== null,
        proven: isProven,
        sourceIp,
        state: 'pending',
      });
      return {
        ok: true,
        deviceCode,
        userCode,
        expiresIn: CODE_TTL_MS / 1000,
        interval: POLL_INTERVAL_S,
      };
    },

    claim(deviceCode) {
      sweep();
      const e = pending.get(deviceCode);
      if (!e) return { status: 'expired_token' };
      if (e.state === 'pending') return { status: 'authorization_pending' };
      pending.delete(deviceCode);
      if (e.state === 'denied') return { status: 'access_denied' };
      // The token takes effect HERE, when the PC actually holds it — not at
      // approval. A CLI that dies between the two leaves an enrolled machine's
      // old token working instead of leaving it with neither.
      const { token, tenant, userId } = e.state.approved;
      const held = repo.get(e.deviceId);
      // Another person enrolled this computer between approval and the poll.
      if (held && held.revokedAt === null && held.userId !== null && held.userId !== userId) {
        return { status: 'access_denied' };
      }
      const wasEnrolled = held !== null;
      const device = repo.enroll({
        id: e.deviceId,
        label: e.label,
        tokenHash: hashDeviceToken(token),
        now: now(),
        tenant,
        userId,
      });
      // A re-enrolled device's old token stopped matching the moment its hash was
      // replaced; anything still streaming on it must be closed like a revocation.
      if (wasEnrolled) notifyRevoked(device.id);
      return { status: 'approved', token, device };
    },

    listPending() {
      sweep();
      return [...pending.values()]
        .filter((e) => e.state === 'pending')
        .map(({ userCode, deviceId, label, createdAt, expiresAt, proven: p, sourceIp }) => ({
          userCode,
          deviceId,
          label,
          createdAt,
          expiresAt,
          proven: p,
          sourceIp,
          // Recomputed: the device may have been enrolled since the code was opened.
          reenroll: repo.get(deviceId) !== null,
        }));
    },

    approve(userCode, tenant = DEFAULT_TENANT_SCOPE, owner = null) {
      sweep();
      const e = byUserCode(userCode);
      const missing = {
        ok: false as const,
        code: 'not_found' as const,
        error: 'no pending code matches',
      };
      if (!e || e.state !== 'pending') return missing;
      // Re-enrolling another organization's device would move it into this one.
      const enrolled = repo.get(e.deviceId);
      if (enrolled && enrolled.organizationId !== tenant.organizationId) return missing;
      const userId = owner?.userId ?? null;
      // A computer stays its person's until revoked: approving a code that
      // claims its id must not hand its identity (and its open work) to someone else.
      if (
        enrolled &&
        enrolled.revokedAt === null &&
        enrolled.userId !== null &&
        enrolled.userId !== userId
      ) {
        return {
          ok: false,
          code: 'conflict',
          error:
            'this computer is enrolled by another person; it can be enrolled again once that device is revoked',
        };
      }
      const token = DEVICE_TOKEN_PREFIX + randomBytes(32).toString('base64url');
      e.state = { approved: { token, tenant, userId } };
      if (owner) {
        ownerRoles.set(roleKey(tenant.organizationId, owner.userId), owner.role);
        generation++;
      }
      // What the device will look like once its poll collects the token (that is
      // when it is written — see `claim`).
      const device: DeviceRecord = enrolled
        ? {
            ...enrolled,
            label: e.label,
            revokedAt: null,
            userId,
            ownerUnconfirmed: false,
            organizationId: tenant.organizationId,
            teamId: tenant.teamId,
          }
        : {
            id: e.deviceId,
            label: e.label,
            createdAt: now(),
            lastSeenAt: null,
            revokedAt: null,
            userId,
            organizationId: tenant.organizationId,
            teamId: tenant.teamId,
          };
      return { ok: true, device };
    },

    deny(userCode) {
      sweep();
      const e = byUserCode(userCode);
      if (!e || e.state !== 'pending') return false;
      e.state = 'denied';
      return true;
    },

    clearPending() {
      sweep();
      let n = 0;
      for (const e of pending.values()) {
        if (e.state !== 'pending') continue;
        e.state = 'denied';
        n++;
      }
      return n;
    },

    list() {
      return repo.list();
    },

    rename(id, label) {
      const clean = cleanLabel(label);
      if (!clean) return { ok: false, error: 'label must be a non-empty string' };
      return repo.setLabel(id, clean) ? { ok: true } : { ok: false, error: 'device not found' };
    },

    revoke(id) {
      const r = repo.revoke(id, now());
      if (r === 'revoked') notifyRevoked(id);
      return r !== 'missing';
    },

    revokeUser(userId, organizationId) {
      const ids: string[] = [];
      for (const d of repo.list()) {
        if (d.userId !== userId || d.organizationId !== organizationId || d.revokedAt !== null) {
          continue;
        }
        if (repo.revoke(d.id, now()) === 'revoked') {
          ids.push(d.id);
          notifyRevoked(d.id);
        }
      }
      return ids;
    },

    confirmOwner(id) {
      return repo.confirmOwner(id);
    },

    verifyToken(token) {
      if (!token.startsWith(DEVICE_TOKEN_PREFIX)) return null;
      const device = repo.findByTokenHash(hashDeviceToken(token));
      if (!device || device.revokedAt !== null) return null;
      if (roleOf(device) === null) return null;
      const t = now();
      if (t - (lastTouched.get(device.id) ?? 0) >= TOUCH_EVERY_MS) {
        lastTouched.set(device.id, t);
        repo.touch(device.id, t);
      }
      return device;
    },

    roleOf,

    memberRole: (userId, organizationId) => ownerRoles.get(roleKey(organizationId, userId)) ?? null,

    setOwnerRole(userId, organizationId, role) {
      if (role) ownerRoles.set(roleKey(organizationId, userId), role);
      else ownerRoles.delete(roleKey(organizationId, userId));
      generation++;
    },

    replaceOwnerRoles(entries, seen) {
      if (seen !== generation) return false;
      const next = new Map<string, MemberRole>();
      for (const e of entries) next.set(roleKey(e.organizationId, e.userId), e.role);
      ownerRoles = next;
      generation++;
      return true;
    },

    ownerRolesGeneration: () => generation,

    onRevoked(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** In-memory repo — tests, and any profile with no device database. */
export function createMemoryDeviceRepo(): DeviceRepo {
  const rows = new Map<string, DeviceRecord & { tokenHash: string | null }>();
  let backfilled = false;
  const strip = (r: DeviceRecord & { tokenHash: string | null }): DeviceRecord => {
    return {
      id: r.id,
      label: r.label,
      createdAt: r.createdAt,
      lastSeenAt: r.lastSeenAt,
      revokedAt: r.revokedAt,
      userId: r.userId,
      ownerUnconfirmed: r.ownerUnconfirmed ?? false,
      organizationId: r.organizationId,
      teamId: r.teamId,
    };
  };
  return {
    get: (id) => {
      const r = rows.get(id);
      return r ? strip(r) : null;
    },
    list: () => [...rows.values()].map(strip).sort((a, b) => a.createdAt - b.createdAt),
    findByTokenHash: (hash) => {
      for (const r of rows.values()) if (r.tokenHash === hash) return strip(r);
      return null;
    },
    enroll: ({ id, label, tokenHash, now, tenant, userId }) => {
      const prev = rows.get(id);
      const row = {
        id,
        label,
        tokenHash,
        createdAt: prev?.createdAt ?? now,
        lastSeenAt: prev?.lastSeenAt ?? null,
        revokedAt: null,
        userId,
        ownerUnconfirmed: false,
        organizationId: tenant.organizationId,
        teamId: tenant.teamId,
      };
      rows.set(id, row);
      return strip(row);
    },
    setLabel: (id, label) => {
      const r = rows.get(id);
      if (!r) return false;
      r.label = label;
      return true;
    },
    revoke: (id, now) => {
      const r = rows.get(id);
      if (!r) return 'missing';
      if (r.revokedAt !== null) return 'already';
      r.revokedAt = now;
      r.tokenHash = null;
      return 'revoked';
    },
    touch: (id, now) => {
      const r = rows.get(id);
      if (r) r.lastSeenAt = now;
    },
    confirmOwner: (id) => {
      const r = rows.get(id);
      if (!r) return false;
      r.ownerUnconfirmed = false;
      return true;
    },
    backfillOwners: (owners) => {
      if (backfilled) return null;
      let n = 0;
      for (const r of rows.values()) {
        const o = r.userId === null ? owners.get(r.organizationId) : undefined;
        if (!o) continue;
        r.userId = o.userId;
        r.ownerUnconfirmed = o.unconfirmed;
        n++;
      }
      backfilled = [...rows.values()].every((r) => r.userId !== null);
      return n;
    },
  };
}
