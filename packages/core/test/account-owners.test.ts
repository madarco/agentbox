import { describe, expect, it } from 'vitest';
import {
  accountOwnedBy,
  freeAccountId,
  migrateAccountsFile,
  personalDefaultId,
  personalDefaultOf,
  resolveOwnerAccount,
  type AccountsFile,
  type LlmAccount,
} from '../src/sync/llm-accounts.js';

const at = '2026-12-03T00:00:00.000Z';
const row = (id: string, extra: Partial<LlmAccount> = {}): LlmAccount => ({
  agent: 'claude',
  id,
  kind: 'login',
  createdAt: at,
  ...extra,
});
const file = (...accounts: LlmAccount[]): AccountsFile => ({ version: 1, accounts });

const FIRST = 'u-first';
const BOB = 'u-bob';

describe('account owners', () => {
  it('reads a row with no owner as the first owner, and every row as everyone on a hub without users', () => {
    expect(accountOwnedBy(row('work'), FIRST, FIRST)).toBe(true);
    expect(accountOwnedBy(row('work'), BOB, FIRST)).toBe(false);
    expect(accountOwnedBy(row('work', { ownerUserId: BOB }), BOB, FIRST)).toBe(true);
    expect(accountOwnedBy(row('work', { ownerUserId: BOB }), FIRST, FIRST)).toBe(false);
    expect(accountOwnedBy(row('work', { ownerUserId: BOB }), 'anyone', null)).toBe(true);
  });

  it('keeps the owner, the asked-for name and the personal default through a read', () => {
    const raw = {
      version: 1,
      accounts: [
        row('work_2', { ownerUserId: BOB, name: 'work' }),
        row('bob_default', { ownerUserId: BOB, personalDefault: true }),
      ],
    };
    const view = migrateAccountsFile(raw, []);
    expect(view.accounts).toEqual(raw.accounts);
  });

  it('suffixes an id another row holds, and gives a readable personal default id', () => {
    const f = file(row('work'), row('bob_default'));
    expect(freeAccountId(f, 'claude', 'work')).toBe('work_2');
    expect(freeAccountId(f, 'claude', 'home')).toBe('home');
    expect(freeAccountId(f, 'claude', 'default')).toBe('default_2');
    expect(personalDefaultId(f, 'claude', 'Bob')).toBe('bob_default_2');
    expect(personalDefaultId(f, 'claude', 'Ana María')).toBe('ana_maria_default');
    expect(personalDefaultId(f, 'claude', '!!!')).toBe('user_default');
    expect(personalDefaultId(f, 'claude', 'x'.repeat(80)).length).toBeLessThanOrEqual(32);
  });
});

describe('resolveOwnerAccount', () => {
  const f = file(
    row('work', { ownerUserId: FIRST }),
    row('work_2', { ownerUserId: BOB, name: 'work' }),
    row('bob_default', { ownerUserId: BOB, personalDefault: true }),
  );

  it("gives the first owner today's rule: the name as given, default when none", () => {
    const base = { file: f, agent: 'claude', owner: FIRST, firstOwner: FIRST };
    expect(resolveOwnerAccount(base)).toEqual({ id: 'default' });
    expect(resolveOwnerAccount({ ...base, requested: 'work' })).toEqual({ id: 'work' });
    expect(resolveOwnerAccount({ ...base, choice: 'work' })).toEqual({ id: 'work' });
  });

  it("resolves another person's names to their own rows, never someone else's", () => {
    const base = { file: f, agent: 'claude', owner: BOB, firstOwner: FIRST };
    expect(resolveOwnerAccount(base)).toEqual({ id: 'bob_default' });
    expect(resolveOwnerAccount({ ...base, requested: 'default' })).toEqual({ id: 'bob_default' });
    expect(resolveOwnerAccount({ ...base, requested: 'work' })).toEqual({ id: 'work_2' });
    expect(resolveOwnerAccount({ ...base, choice: 'work_2' })).toEqual({ id: 'work_2' });
    // A choice that is not theirs falls back to their own default.
    expect(resolveOwnerAccount({ ...base, choice: 'work' })).toEqual({ id: 'work_2' });
    expect(resolveOwnerAccount({ ...base, requested: 'nope' })).toEqual({
      problem: "no claude account 'nope' of this box's owner",
    });
  });

  it('refuses a person with no login of their own, rather than the hub default', () => {
    const r = resolveOwnerAccount({ file: f, agent: 'claude', owner: 'u-carl', firstOwner: FIRST });
    expect(r).toEqual({ problem: "the box's owner has no claude login on this hub" });
    expect(personalDefaultOf(f, 'claude', 'u-carl')).toBeUndefined();
  });

  it('is the plain name on a hub without users', () => {
    const r = resolveOwnerAccount({ file: f, agent: 'claude', owner: BOB, firstOwner: null });
    expect(r).toEqual({ id: 'default' });
  });
});
