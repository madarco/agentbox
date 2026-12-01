// GET /api/v1/approvals: served by the approvals contract (packages/hub-api/src/approvals.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = restRoute('/approvals');
