// GET /api/v1/projects/{id}/bots: served by the projects contract (packages/hub-api/src/projects.ts).
import { projectsRestRoute } from '@/app/(projects)/lib/rest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = projectsRestRoute('/projects/{id}/bots');
export const GET = handler;
