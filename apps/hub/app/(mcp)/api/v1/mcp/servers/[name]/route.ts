// GET, PUT, PATCH, DELETE /api/v1/mcp/servers/{name}: served by the mcp contract (packages/hub-api/src/mcp.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/mcp/servers/{name}');
export const GET = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;
