// GET /api/v1/mcp/machines/{id}/compare: served by the mcp contract (packages/hub-api/src/mcp.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/mcp/machines/{id}/compare');
export const GET = handler;
