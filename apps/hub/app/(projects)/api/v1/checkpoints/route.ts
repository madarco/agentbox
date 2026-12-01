// GET|DELETE /api/v1/checkpoints: served by the projects contract (packages/hub-api/src/projects.ts).
import { projectsRestRoute } from '@/app/(projects)/lib/rest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = projectsRestRoute('/checkpoints');
export const GET = handler;
export const DELETE = handler;
