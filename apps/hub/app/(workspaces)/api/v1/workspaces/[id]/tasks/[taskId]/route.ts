import { bodyRoute } from '@/app/(workspaces)/lib/rest';
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = restRoute('/workspaces/{id}/tasks/{taskId}');
export const POST = bodyRoute('/workspaces/{id}/tasks/{taskId}');
export const DELETE = restRoute('/workspaces/{id}/tasks/{taskId}');
