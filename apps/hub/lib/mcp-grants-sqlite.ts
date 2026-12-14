// MCP client registrations and grants on `node:sqlite`, in their own file next
// to `devices.db` (the same reasons: one owner per database file, no contention).
//
// Imported only by server.ts (dynamically), never by a Next route: those reach
// the service through `globalThis.__AGENTBOX_HUB_MCP_GRANTS`.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  McpClientRecord,
  McpGrantRecord,
  McpGrantRepo,
} from '../app/(mcp-clients)/lib/grants';

interface ClientRow {
  client_id: string;
  client_name: string;
  redirect_uris: string;
  created_at: number;
}

interface GrantRow {
  id: string;
  client_id: string;
  user_id: string | null;
  organization_id: string;
  team_id: string | null;
  scopes: string;
  redirect_uri: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  access_hash: string | null;
  access_expires_at: number | null;
  prev_access_hash: string | null;
  prev_access_expires_at: number | null;
  refresh_hash: string | null;
  prev_refresh_hash: string | null;
  refresh_expires_at: number | null;
}

const num = (v: number | null): number | null => (v === null ? null : Number(v));

const toClient = (r: ClientRow): McpClientRecord => ({
  clientId: r.client_id,
  clientName: r.client_name,
  redirectUris: JSON.parse(r.redirect_uris) as string[],
  createdAt: Number(r.created_at),
});

const toGrant = (r: GrantRow): McpGrantRecord => ({
  id: r.id,
  clientId: r.client_id,
  userId: r.user_id,
  organizationId: r.organization_id,
  teamId: r.team_id,
  scopes: r.scopes.split(' ').filter(Boolean),
  redirectUri: r.redirect_uri,
  createdAt: Number(r.created_at),
  lastUsedAt: num(r.last_used_at),
  revokedAt: num(r.revoked_at),
  accessHash: r.access_hash,
  accessExpiresAt: num(r.access_expires_at),
  prevAccessHash: r.prev_access_hash,
  prevAccessExpiresAt: num(r.prev_access_expires_at),
  refreshHash: r.refresh_hash,
  prevRefreshHash: r.prev_refresh_hash,
  refreshExpiresAt: num(r.refresh_expires_at),
});

/** Record field -> column, for the patch update. */
const COLUMN: Record<keyof McpGrantRecord, string> = {
  id: 'id',
  clientId: 'client_id',
  userId: 'user_id',
  organizationId: 'organization_id',
  teamId: 'team_id',
  scopes: 'scopes',
  redirectUri: 'redirect_uri',
  createdAt: 'created_at',
  lastUsedAt: 'last_used_at',
  revokedAt: 'revoked_at',
  accessHash: 'access_hash',
  accessExpiresAt: 'access_expires_at',
  prevAccessHash: 'prev_access_hash',
  prevAccessExpiresAt: 'prev_access_expires_at',
  refreshHash: 'refresh_hash',
  prevRefreshHash: 'prev_refresh_hash',
  refreshExpiresAt: 'refresh_expires_at',
};

export async function openSqliteMcpGrantRepo(path: string): Promise<McpGrantRepo> {
  const { DatabaseSync } = await import('node:sqlite');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_oauth_client (
    client_id TEXT PRIMARY KEY,
    client_name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    granted INTEGER NOT NULL DEFAULT 0
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_oauth_grant (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    user_id TEXT,
    organization_id TEXT NOT NULL,
    team_id TEXT,
    scopes TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER,
    access_hash TEXT UNIQUE,
    access_expires_at INTEGER,
    prev_access_hash TEXT,
    prev_access_expires_at INTEGER,
    refresh_hash TEXT UNIQUE,
    prev_refresh_hash TEXT,
    refresh_expires_at INTEGER
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS mcp_oauth_grant_prev ON mcp_oauth_grant (prev_refresh_hash)');

  const insertClient = db.prepare(
    'INSERT INTO mcp_oauth_client (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)',
  );
  const getClient = db.prepare('SELECT * FROM mcp_oauth_client WHERE client_id = ?');
  const deleteUnused = db.prepare(
    // Only registrations that never got a grant: a client whose grants were
    // revoked keeps its id, which it reuses on its next sign-in.
    'DELETE FROM mcp_oauth_client WHERE created_at < ? AND granted = 0',
  );
  const insertGrant = db.prepare(
    `INSERT INTO mcp_oauth_grant (id, client_id, user_id, organization_id, team_id, scopes,
       redirect_uri, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const getGrant = db.prepare('SELECT * FROM mcp_oauth_grant WHERE id = ?');
  const markGranted = db.prepare('UPDATE mcp_oauth_client SET granted = 1 WHERE client_id = ?');
  const byColumn = {
    access: db.prepare('SELECT * FROM mcp_oauth_grant WHERE access_hash = ?'),
    prevAccess: db.prepare('SELECT * FROM mcp_oauth_grant WHERE prev_access_hash = ?'),
    refresh: db.prepare('SELECT * FROM mcp_oauth_grant WHERE refresh_hash = ?'),
    prevRefresh: db.prepare('SELECT * FROM mcp_oauth_grant WHERE prev_refresh_hash = ?'),
  };
  const listGrants = db.prepare('SELECT * FROM mcp_oauth_grant ORDER BY created_at DESC');
  const deleteStale = db.prepare(
    `DELETE FROM mcp_oauth_grant WHERE (revoked_at IS NOT NULL AND revoked_at < ?)
       OR (revoked_at IS NULL AND refresh_expires_at IS NOT NULL AND refresh_expires_at < ?)`,
  );

  return {
    insertClient(c) {
      insertClient.run(c.clientId, c.clientName, JSON.stringify(c.redirectUris), c.createdAt);
    },
    getClient(id) {
      const r = getClient.get(id) as ClientRow | undefined;
      return r ? toClient(r) : null;
    },
    deleteUnusedClients(before) {
      return Number(deleteUnused.run(before).changes);
    },
    insertGrant(g) {
      insertGrant.run(
        g.id,
        g.clientId,
        g.userId,
        g.organizationId,
        g.teamId,
        g.scopes.join(' '),
        g.redirectUri,
        g.createdAt,
      );
      markGranted.run(g.clientId);
    },
    updateGrant(id, patch) {
      const keys = (Object.keys(patch) as Array<keyof McpGrantRecord>).filter(
        (k) => k !== 'id' && patch[k] !== undefined,
      );
      if (keys.length === 0) return;
      const sets = keys.map((k) => `${COLUMN[k]} = ?`).join(', ');
      const values = keys.map((k) => {
        const v = patch[k];
        return Array.isArray(v) ? v.join(' ') : (v as string | number | null);
      });
      db.prepare(`UPDATE mcp_oauth_grant SET ${sets} WHERE id = ?`).run(...values, id);
    },
    getGrant(id) {
      const r = getGrant.get(id) as GrantRow | undefined;
      return r ? toGrant(r) : null;
    },
    grantBy(column, hash) {
      const r = byColumn[column].get(hash) as GrantRow | undefined;
      return r ? toGrant(r) : null;
    },
    listGrants() {
      return (listGrants.all() as unknown as GrantRow[]).map(toGrant);
    },
    deleteStaleGrants(before) {
      return Number(deleteStale.run(before, before).changes);
    },
  };
}
