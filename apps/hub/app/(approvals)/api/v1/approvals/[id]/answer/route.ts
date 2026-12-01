// POST /api/v1/approvals/{id}/answer: served by the approvals contract (packages/hub-api/src/approvals.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = restRoute('/approvals/{id}/answer');
