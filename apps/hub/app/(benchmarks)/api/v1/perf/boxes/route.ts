import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/perf/boxes');
export const GET = handler;
