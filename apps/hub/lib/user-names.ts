// Display names of hub users, for payloads that name a person (a device's
// owner, a task's assignee and author). Plain node with relative imports:
// server.ts loads its callers under tsx.
import { inArray } from 'drizzle-orm';
import type { AuthDb } from './db/index';

/** Display names (the name, else the email) by user id. Unknown ids are left out. */
export async function userNames(authDb: AuthDb, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const { db, t } = authDb;
  const rows = await db
    .select({ id: t.user.id, name: t.user.name, email: t.user.email })
    .from(t.user)
    .where(inArray(t.user.id, unique));
  return new Map(rows.map((r) => [r.id, r.name || r.email]));
}
