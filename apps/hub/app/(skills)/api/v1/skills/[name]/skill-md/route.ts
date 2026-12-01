// GET, PUT /api/v1/skills/:name/skill-md: served by the skills contract (packages/hub-api/src/skills.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/skills/{name}/skill-md');
export const GET = handler;
export const PUT = handler;
