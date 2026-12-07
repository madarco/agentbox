// GET /api/v1/mcp/servers/{name}/calls: served by the mcp contract (packages/hub-api/src/mcp.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/mcp/servers/{name}/calls');
export const GET = handler;
