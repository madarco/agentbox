// /api/rpc/<domain>/<procedure>: the contract in oRPC's RPC encoding, for the
// hub's own pages (lib/orpc-client.ts). proxy.ts gates it like /api/v1.
import { handleRpc } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handleRpc;
export const POST = handleRpc;
