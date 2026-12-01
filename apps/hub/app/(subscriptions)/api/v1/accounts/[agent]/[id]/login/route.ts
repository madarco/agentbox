import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/accounts/{agent}/{id}/login');
export const POST = handler;
export const GET = handler;
export const DELETE = handler;
