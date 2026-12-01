// GET|PUT /api/v1/checkouts: served by the projects contract (packages/hub-api/src/projects.ts).
import { projectsRestRoute } from '@/app/(projects)/lib/rest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = projectsRestRoute('/checkouts');
export const GET = handler;
export const PUT = handler;
