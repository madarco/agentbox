// GET /api/v1/skill-bindings/resolve: served by the skills contract (packages/hub-api/src/skills.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/skill-bindings/resolve');
export const GET = handler;
