import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/workspaces/{id}/timeline/events');
export const POST = handler;
