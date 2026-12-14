// The Subscriptions page on a hub with users: the viewer's own first, then each
// other person's (an admin lists everyone's). A hub that names no owners keeps
// one untitled section, as before.

export interface OwnedAccount {
  owner?: { id: string; name: string };
}

export interface OwnerSection<A> {
  /** Null when the page shows one list (no owners, or only the viewer's). */
  title: string | null;
  ownerId: string | null;
  accounts: A[];
}

export function ownerSections<A extends OwnedAccount>(
  accounts: readonly A[],
  meId: string | undefined,
): OwnerSection<A>[] {
  const others = accounts.some((a) => a.owner && a.owner.id !== meId);
  if (!others) return [{ title: null, ownerId: meId ?? null, accounts: [...accounts] }];
  const byOwner = new Map<string, { name: string; accounts: A[] }>();
  for (const a of accounts) {
    const id = a.owner?.id ?? '';
    const entry = byOwner.get(id) ?? { name: a.owner?.name ?? 'Nobody', accounts: [] };
    entry.accounts.push(a);
    byOwner.set(id, entry);
  }
  const sections = [...byOwner.entries()].map(([id, e]) => ({
    title: id === meId ? 'Yours' : `${e.name}'s`,
    ownerId: id || null,
    accounts: e.accounts,
  }));
  return sections.sort(
    (x, y) =>
      Number(y.ownerId === meId) - Number(x.ownerId === meId) ||
      (x.title ?? '').localeCompare(y.title ?? ''),
  );
}
