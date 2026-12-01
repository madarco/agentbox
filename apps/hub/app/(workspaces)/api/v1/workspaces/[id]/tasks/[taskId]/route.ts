import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/workspaces/{id}/tasks/{taskId}');
export const GET = handler;
export const POST = handler;
export const DELETE = handler;
