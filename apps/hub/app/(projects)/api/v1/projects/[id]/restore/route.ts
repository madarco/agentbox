// POST /api/v1/projects/{id}/restore: served by the projects contract (packages/hub-api/src/projects.ts).
import { projectsRestRoute } from '@/app/(projects)/lib/rest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = projectsRestRoute('/projects/{id}/restore');
export const POST = handler;
