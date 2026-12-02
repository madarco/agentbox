// GET, DELETE /api/v1/projects/{id}: served by the projects contract (packages/hub-api/src/projects.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/projects/{id}');
export const GET = handler;
export const DELETE = handler;
