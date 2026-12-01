// POST /api/v1/projects/{id}/create-preflight: served by the projects contract (packages/hub-api/src/projects.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/projects/{id}/create-preflight');
export const POST = handler;
