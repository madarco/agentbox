import { bodyRoute } from '@/app/(workspaces)/lib/rest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = bodyRoute('/managers/{id}/pin');
export const POST = handler;
