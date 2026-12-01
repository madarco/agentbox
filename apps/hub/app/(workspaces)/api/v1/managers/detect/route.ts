import { bodyRoute } from '@/app/(workspaces)/lib/rest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = bodyRoute('/managers/detect');
export const POST = handler;
