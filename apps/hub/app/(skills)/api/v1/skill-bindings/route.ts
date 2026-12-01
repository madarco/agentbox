// GET, PUT /api/v1/skill-bindings: served by the skills contract (packages/hub-api/src/skills.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/skill-bindings');
export const GET = handler;
export const PUT = handler;
