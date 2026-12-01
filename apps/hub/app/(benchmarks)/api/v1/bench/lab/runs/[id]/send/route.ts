import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/bench/lab/runs/{id}/send');
export const GET = handler;
export const POST = handler;
