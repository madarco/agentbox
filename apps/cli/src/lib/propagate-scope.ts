// Which boxes a credential fan-out may reach, from what the hub knows and this
// machine's records do not: each registration's account for the agent (it wins
// over a record, both ways) and, on a hub with users, each box's owner (a login
// only goes to boxes whose owner owns the account). Pure.

export interface PropagateScope {
  agent: string;
  account: string;
  /** Box id -> the account its registration runs `agent` on. */
  registered?: ReadonlyMap<string, string>;
  /** Box id -> its owner, from its registration. */
  boxOwners?: ReadonlyMap<string, string>;
  /** The hub's first owner; absent on a hub without users (no owner filter). */
  firstOwner?: string;
  /** The account's owner (absent: the first owner's). */
  accountOwner?: string;
}

/** `box=value` pairs as a map (a malformed pair is skipped). */
export function pairsOf(pairs: readonly string[] | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const pair of pairs ?? []) {
    const eq = pair.indexOf('=');
    if (eq > 0) out.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return out;
}

export function scopePropagateBoxes<
  B extends { id: string; ownerUserId?: string; accounts?: Record<string, string> },
>(boxes: readonly B[], s: PropagateScope): B[] {
  const first = s.firstOwner;
  const owned = (b: B): boolean =>
    !first || (s.boxOwners?.get(b.id) ?? b.ownerUserId ?? first) === (s.accountOwner ?? first);
  return boxes.filter(owned).map((b) => {
    const a = s.registered?.get(b.id);
    return a === undefined ? b : { ...b, accounts: { ...b.accounts, [s.agent]: a } };
  });
}
