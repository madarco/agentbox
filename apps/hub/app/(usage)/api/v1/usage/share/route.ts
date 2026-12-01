import { withRetryAfter } from '@/app/(usage)/lib/retry-after';
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = withRetryAfter(restRoute('/usage/share'));
export const GET = handler;
export const POST = handler;
