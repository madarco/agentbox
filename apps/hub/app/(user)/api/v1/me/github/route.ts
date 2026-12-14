import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/me/github');
export const GET = handler;
export const POST = handler;
export const DELETE = handler;
