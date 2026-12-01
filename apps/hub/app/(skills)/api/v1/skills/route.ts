// GET, POST /api/v1/skills: served by the skills contract (packages/hub-api/src/skills.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/skills');
export const GET = handler;
export const POST = handler;
