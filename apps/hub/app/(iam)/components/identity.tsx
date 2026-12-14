'use client';

// The signed-in person as the page shell knows them (from the dashboard
// layout, server-side), the organization switcher in the sidebar header, and
// the redirect that keeps someone who owes a second factor on the Security
// page. A hub without users (localhost) has no identity: nothing here renders.

import { usePathname, useRouter } from 'next/navigation';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Icons } from '@/components/icons';
import { MenuItem, MenuLabel, MenuSeparator, Popover } from '@/components/ui/popover';
import { hubRpc } from '@/lib/orpc-client';
import {
  deniedReason,
  getRoleDisplayName,
  hasPermission,
  type MemberRole,
  type Permission,
} from '@/lib/permissions';
import { cn } from '@/lib/utils';
import { TWO_FACTOR_SETUP_PATH, TWO_FACTOR_SETUP_URL } from '@/lib/two-factor-paths';

export interface ShellIdentity {
  kind: 'member';
  user: { id: string; name: string; email: string };
  role: MemberRole;
  organizations: { id: string; name: string; role: MemberRole; active: boolean }[];
  setupRequired: boolean;
}

const IdentityContext = createContext<ShellIdentity | null>(null);

export function IdentityProvider({
  identity,
  children,
}: {
  identity: ShellIdentity | null;
  children: ReactNode;
}) {
  return <IdentityContext.Provider value={identity}>{children}</IdentityContext.Provider>;
}

/** Null on a hub without users. */
export function useIdentity(): ShellIdentity | null {
  return useContext(IdentityContext);
}

/** Whether the signed-in member's role holds `permission`; false without users. */
export function useCan(permission: Permission): boolean {
  const id = useIdentity();
  return id ? hasPermission(id.role, permission) : false;
}

/**
 * Why the person may not use a control that needs `permission`; undefined when
 * they may. What the gate (lib/access-policy.ts) would answer, shown before the
 * call: a hub without users acts as its owner, and someone who owes a second
 * factor as a member.
 */
export function useDenied(permission: Permission): string | undefined {
  const id = useIdentity();
  if (!id) return undefined;
  if (!id.setupRequired) return deniedReason(id.role, permission);
  // Every write waits for the second factor (lib/access-policy.ts); reads go on as a member.
  const read = /^view|^openBox$/.test(permission);
  return !read || deniedReason('member', permission)
    ? 'Needs two-step sign-in set up first'
    : undefined;
}

/** One line that says why the controls of a page or section are missing or off. */
export function DeniedNote({
  permission,
  className,
}: {
  permission: Permission;
  className?: string;
}) {
  const denied = useDenied(permission);
  if (!denied) return null;
  return (
    <div className={cn('flex items-center gap-1.5 text-[12.5px] text-muted-foreground', className)}>
      <Icons.lock className="size-3.5 flex-none" />
      <span>{denied} to change this.</span>
    </div>
  );
}

/** The part of an email before the `@`, as the avatar's seed and a fallback name. */
export function loginOf(email: string): string {
  return email.split('@')[0] || email;
}

/**
 * While the organization requires a second factor the person lacks, every page
 * but Security sends them there. Writes are refused server-side regardless.
 */
export function TwoFactorGate() {
  const id = useIdentity();
  const pathname = usePathname();
  const router = useRouter();
  // An owner keeps the Organization page, where the requirement can be lifted.
  const open =
    pathname === TWO_FACTOR_SETUP_PATH ||
    (pathname === '/settings/organization' &&
      Boolean(id && hasPermission(id.role, 'manageOrganization')));
  const blocked = Boolean(id?.setupRequired) && !open;
  useEffect(() => {
    if (blocked) router.replace(TWO_FACTOR_SETUP_URL);
  }, [blocked, router]);
  return null;
}

/** The sidebar header on a hub with users: the active organization and a switcher. */
export function OrgSwitcher() {
  const id = useIdentity();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  if (!id) return null;
  const active = id.organizations.find((o) => o.active) ?? id.organizations[0];
  const name = active?.name ?? 'Organization';

  const switchTo = async (organizationId: string, close: () => void) => {
    setError(null);
    try {
      await hubRpc.iam.setActiveOrganization({ organizationId });
      close();
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Popover
      align="start"
      className="w-64"
      trigger={(open, toggle) => (
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          aria-haspopup="menu"
          title={name}
          className="sb-center flex h-12 w-full cursor-pointer items-center gap-2 rounded-md border-0 bg-transparent px-2 text-left transition-colors hover:bg-sidebar-hover"
        >
          <img src="/logo.svg" alt="" width={32} height={32} className="size-8 flex-none" />
          <span className="sb-hide grid min-w-0 flex-1 leading-tight">
            <span className="truncate text-sm font-semibold">{name}</span>
            <span className="truncate font-mono text-[11px] text-muted-foreground">
              {getRoleDisplayName(id.role).toLowerCase()} · remote hub
            </span>
          </span>
          <Icons.chevUD className="sb-hide size-4 text-muted-foreground" />
        </button>
      )}
    >
      {(close) => (
        <div>
          <MenuLabel>Organizations</MenuLabel>
          {id.organizations.map((o) => (
            <MenuItem
              key={o.id}
              icon={Icons.users}
              checked={o.active}
              onClick={() => (o.active ? close() : void switchTo(o.id, close))}
            >
              <span className="grid leading-tight">
                <span className="truncate">{o.name}</span>
                <span className="text-[11px] text-muted-foreground">
                  {getRoleDisplayName(o.role)}
                </span>
              </span>
            </MenuItem>
          ))}
          {error ? (
            <div className="px-2 py-1 font-mono text-[11px] text-red-400">{error}</div>
          ) : null}
          <MenuSeparator />
          {hasPermission(id.role, 'viewOrganizationSettings') ? (
            <MenuItem
              icon={Icons.settings}
              onClick={() => {
                close();
                router.push('/settings/organization');
              }}
            >
              Organization settings
            </MenuItem>
          ) : null}
          <MenuItem
            icon={Icons.users}
            onClick={() => {
              close();
              router.push('/settings/members');
            }}
          >
            Members
          </MenuItem>
        </div>
      )}
    </Popover>
  );
}
