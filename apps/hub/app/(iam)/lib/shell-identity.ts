// Who the page shell shows in the sidebar: the signed-in person, their
// organizations and role, and whether they still owe a second factor. Null on
// a hub without users (localhost), which shows none of it.
import { authMode } from '@/lib/auth-config';
import { getAuthDb } from '@/lib/db/index';
import { getSession } from '@/lib/session';
import { twoFactorRequirementUnmet } from '@/lib/two-factor-requirement';
import type { ShellIdentity } from '../components/identity';
import type { SignedInSession } from './context';
import { listOrganizations } from './organization';

export type ShellIdentityResult = { kind: 'no-users' } | { kind: 'signed-out' } | ShellIdentity;

export async function getShellIdentity(): Promise<ShellIdentityResult> {
  if (authMode() !== 'password') return { kind: 'no-users' };
  const session = await getSession();
  if (!session?.user) return { kind: 'signed-out' };
  const authDb = await getAuthDb();
  const s = session as SignedInSession;
  const [organizations, setupRequired] = await Promise.all([
    listOrganizations(authDb, s),
    twoFactorRequirementUnmet(authDb, { userId: s.user.id, organizationId: s.organizationId }),
  ]);
  return {
    kind: 'member',
    user: s.user,
    role: s.memberRole,
    organizations: organizations.map((o) => ({
      id: o.id,
      name: o.name,
      role: o.role,
      active: o.active,
    })),
    setupRequired,
  };
}
