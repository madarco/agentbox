import { bodyRoute } from '@/app/(workspaces)/lib/rest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = bodyRoute('/managers/{id}/notes');
export const POST = handler;
