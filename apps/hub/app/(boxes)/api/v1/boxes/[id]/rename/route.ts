import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/boxes/{id}/rename');
export const POST = handler;
