// Where `GET /api/v1/approvals` reads from, in the order lib/boxes/source.ts
// resolves the dashboard: the in-process host backend, else the hosted
// Postgres store, else nothing.
import type { TenantFilter } from '@agentbox/core';
import type { Approval } from '@/lib/boxes/types';

export async function readApprovals(filter: TenantFilter): Promise<Approval[]> {
  const backend = globalThis.__AGENTBOX_HUB_BACKEND;
  if (backend) return backend.listApprovals(filter);
  // Only this path needs the Postgres source, a server-only module: the router
  // that imports this file is also loaded where none is configured.
  const pg = await import('@/app/(boxes)/lib/postgres-source');
  return pg.hasPostgresSource() ? pg.getPostgresApprovals(filter) : [];
}
