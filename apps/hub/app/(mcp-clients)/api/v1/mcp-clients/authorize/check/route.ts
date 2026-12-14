// POST /api/v1/mcp-clients/authorize/check: served by the MCP clients contract (packages/hub-api/src/mcp-clients.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/mcp-clients/authorize/check');
export const POST = handler;
