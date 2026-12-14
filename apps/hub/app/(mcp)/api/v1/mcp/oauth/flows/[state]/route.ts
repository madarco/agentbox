// GET /api/v1/mcp/oauth/flows/{state}: served by the mcp contract (packages/hub-api/src/mcp.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/mcp/oauth/flows/{state}');
export const GET = handler;
