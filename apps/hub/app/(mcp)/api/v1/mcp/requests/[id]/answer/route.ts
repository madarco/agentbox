// POST /api/v1/mcp/requests/{id}/answer: served by the mcp contract (packages/hub-api/src/mcp.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/mcp/requests/{id}/answer');
export const POST = handler;
