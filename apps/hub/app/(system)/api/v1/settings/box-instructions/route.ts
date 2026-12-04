import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/settings/box-instructions');
export const GET = handler;
export const PUT = handler;
