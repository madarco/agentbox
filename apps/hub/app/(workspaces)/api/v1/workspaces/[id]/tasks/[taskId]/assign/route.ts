import { bodyRoute } from '@/app/(workspaces)/lib/rest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = bodyRoute('/workspaces/{id}/tasks/{taskId}/assign');
export const POST = handler;
