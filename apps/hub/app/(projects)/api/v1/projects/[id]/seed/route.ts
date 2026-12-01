// GET /api/v1/projects/{id}/seed: served by the projects contract (packages/hub-api/src/projects.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/projects/{id}/seed');
export const GET = handler;
