import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/bench/lab/token');
export const GET = handler;
export const PUT = handler;
export const DELETE = handler;
