// POST, DELETE /api/v1/skills/:name/team: served by the skills contract (packages/hub-api/src/skills.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/skills/{name}/team');
export const POST = handler;
export const DELETE = handler;
