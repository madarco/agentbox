// GET /api/v1/skill-machines/:id/compare: served by the skills contract (packages/hub-api/src/skills.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/skill-machines/{id}/compare');
export const GET = handler;
