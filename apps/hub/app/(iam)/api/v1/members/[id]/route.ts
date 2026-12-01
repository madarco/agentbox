import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/members/{id}');
export const DELETE = handler;
export const PATCH = handler;
