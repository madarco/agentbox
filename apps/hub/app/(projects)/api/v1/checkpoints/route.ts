// GET|DELETE /api/v1/checkpoints: served by the projects contract (packages/hub-api/src/projects.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/checkpoints');
export const GET = handler;
export const DELETE = handler;
