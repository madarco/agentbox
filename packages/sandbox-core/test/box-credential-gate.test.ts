// The gate a box's refreshed login goes through (the relay's fan-out): a login
// that does not say whose it is never replaces an account's stored copy.
import { describe, expect, it } from 'vitest';
import {
  IDENTITY_MISMATCH,
  IDENTITY_UNVERIFIABLE,
  shouldAcceptBoxCredentialUpdate,
  shouldAcceptCredentialUpdate,
} from '../src/sync/concerns/credentials.js';

const claude = (exp: number, who?: { account?: string; org?: string }) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: exp,
      ...(who?.account ? { accountUuid: who.account } : {}),
      ...(who?.org ? { organizationUuid: who.org } : {}),
    },
  });
const A = { account: 'acct-a', org: 'org-a' };
const B = { account: 'acct-b', org: 'org-b' };
const owned = { ownerOwnsAccount: true };
const foreign = { ownerOwnsAccount: false };

describe('shouldAcceptBoxCredentialUpdate (claude)', () => {
  it('takes a newer login of the same owner', () => {
    expect(
      shouldAcceptBoxCredentialUpdate('claude', claude(200, A), claude(100, A), owned),
    ).toEqual(expect.objectContaining({ accept: true }));
  });

  it("refuses another person's login, newer or not", () => {
    expect(
      shouldAcceptBoxCredentialUpdate('claude', claude(900, B), claude(100, A), owned),
    ).toEqual({
      accept: false,
      reason: IDENTITY_MISMATCH,
    });
  });

  it('refuses a login with the identity fields stripped, which the plain gate took on expiry', () => {
    const stripped = claude(900);
    expect(shouldAcceptCredentialUpdate('claude', stripped, claude(100, A)).accept).toBe(true);
    expect(shouldAcceptBoxCredentialUpdate('claude', stripped, claude(100, A), owned)).toEqual({
      accept: false,
      reason: IDENTITY_UNVERIFIABLE,
    });
    // Also with nothing stored yet, and with a stored copy that has none either.
    expect(shouldAcceptBoxCredentialUpdate('claude', stripped, null, owned).accept).toBe(false);
    expect(shouldAcceptBoxCredentialUpdate('claude', stripped, claude(100), owned).accept).toBe(
      false,
    );
  });

  it("lets a login with fields replace a stored copy without them, only for the account's owner", () => {
    const old = claude(100); // a Keychain-derived login, or an old Daytona default copy
    expect(shouldAcceptBoxCredentialUpdate('claude', claude(200, A), old, owned).accept).toBe(true);
    expect(shouldAcceptBoxCredentialUpdate('claude', claude(200, A), old, foreign)).toEqual({
      accept: false,
      reason: IDENTITY_UNVERIFIABLE,
    });
    // Newest-wins still applies.
    expect(shouldAcceptBoxCredentialUpdate('claude', claude(50, A), old, owned).accept).toBe(false);
  });

  it('refuses two logins that name an owner on no common field', () => {
    const accountOnly = claude(200, { account: 'acct-a' });
    const orgOnly = claude(100, { org: 'org-a' });
    expect(shouldAcceptBoxCredentialUpdate('claude', accountOnly, orgOnly, owned)).toEqual({
      accept: false,
      reason: IDENTITY_UNVERIFIABLE,
    });
  });
});

describe('shouldAcceptBoxCredentialUpdate (other agents)', () => {
  const codex = (id: string | null, v: number) =>
    JSON.stringify({ tokens: { access: `x${String(v)}`, ...(id ? { account_id: id } : {}) } });

  it('codex: refuses a login without account_id, takes one of the same account', () => {
    expect(shouldAcceptBoxCredentialUpdate('codex', codex(null, 2), codex('a', 1), owned)).toEqual({
      accept: false,
      reason: IDENTITY_UNVERIFIABLE,
    });
    expect(
      shouldAcceptBoxCredentialUpdate('codex', codex('a', 2), codex('a', 1), owned).accept,
    ).toBe(true);
    expect(shouldAcceptBoxCredentialUpdate('codex', codex('b', 2), codex('a', 1), owned)).toEqual({
      accept: false,
      reason: IDENTITY_MISMATCH,
    });
  });

  // Their login files declare no identity field: neither side can ever carry
  // one, so the plain gate applies, exactly as before.
  it.each(['opencode', 'pi'])('%s keeps the plain gate (no identity fields declared)', (agent) => {
    const a = JSON.stringify({ provider: { key: 'one' } });
    const b = JSON.stringify({ provider: { key: 'two' } });
    expect(shouldAcceptBoxCredentialUpdate(agent, b, a, foreign)).toEqual(
      shouldAcceptCredentialUpdate(agent, b, a),
    );
  });
});
