import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/workspaces/{id}/timeline');
export const GET = handler;
