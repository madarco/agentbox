// A person's profile as another member reads it: their commit identity and
// GitHub login, never a token, and nobody outside the organization.
import { describe, expect, it } from 'vitest';
import type { GitHubLink, UserGitIdentity } from '@agentbox/hub-api';
import {
  describeMemberProfile,
  type MemberProfileDeps,
  type ProfilePerson,
} from '../app/(user)/lib/member-profile';

const ADA: ProfilePerson = {
  user: { id: 'u-a', name: 'Ada', email: 'ada@acme.dev', image: null },
  role: 'admin',
  memberSince: '2026-12-01T00:00:00.000Z',
};
const GONE: ProfilePerson = {
  user: { id: 'u-g', name: 'Gone', email: 'gone@acme.dev', image: null },
  role: null,
  deactivatedAt: '2026-12-02T00:00:00.000Z',
};

function deps(over: Partial<MemberProfileDeps> = {}): MemberProfileDeps {
  const people: Record<string, ProfilePerson> = { 'u-a': ADA, 'u-g': GONE };
  return {
    person: (id, org) => Promise.resolve(org === 'org-1' ? (people[id] ?? null) : null),
    gitIdentity: (): Promise<UserGitIdentity> =>
      Promise.resolve({
        identity: null,
        effective: { name: 'Ada', email: '1+ada@users.noreply.github.com', source: 'owner-github' },
      }),
    github: (): Promise<GitHubLink> =>
      Promise.resolve({
        configured: true,
        linked: true,
        login: 'ada-gh',
        githubId: 1,
        noreply: '1+ada@users.noreply.github.com',
        accessTokenExpiresAt: '2026-12-04T00:00:00.000Z',
        pending: {
          userCode: 'ABCD-1234',
          verificationUri: 'https://github.com/login/device',
          expiresAt: '2026-12-04T00:00:00.000Z',
          state: 'pending',
        },
      }),
    ...over,
  };
}

describe('member profile', () => {
  it('names the commit identity and the GitHub login, and nothing of the sign-in', async () => {
    const p = await describeMemberProfile('u-a', 'org-1', deps());
    expect(p).toEqual({
      user: ADA.user,
      role: 'admin',
      memberSince: ADA.memberSince,
      gitIdentity: { name: 'Ada', email: '1+ada@users.noreply.github.com', source: 'owner-github' },
      github: { configured: true, linked: true, login: 'ada-gh' },
    });
    expect(JSON.stringify(p)).not.toContain('ABCD-1234');
  });

  it('keeps a removed person readable, with no role', async () => {
    const p = await describeMemberProfile('u-g', 'org-1', deps());
    expect(p?.role).toBeNull();
    expect(p?.deactivatedAt).toBe(GONE.deactivatedAt);
  });

  it('is null for someone outside the organization', async () => {
    expect(await describeMemberProfile('u-a', 'org-2', deps())).toBeNull();
    expect(await describeMemberProfile('u-x', 'org-1', deps())).toBeNull();
  });

  it('a failing lookup is named unavailable instead of failing the page', async () => {
    const p = await describeMemberProfile(
      'u-a',
      'org-1',
      deps({
        gitIdentity: () => Promise.reject(new Error('disk')),
        github: () => Promise.reject(new Error('disk')),
      }),
    );
    expect(p?.gitIdentity).toBeNull();
    expect(p?.github).toEqual({ configured: false, linked: false });
    expect(p?.unavailable).toEqual(['gitIdentity', 'github']);
  });
});
