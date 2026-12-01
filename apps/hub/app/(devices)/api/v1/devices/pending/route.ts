// GET and DELETE /api/v1/devices/pending: served by the devices contract (packages/hub-api/src/devices.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/devices/pending');
export const GET = handler;
export const DELETE = handler;
