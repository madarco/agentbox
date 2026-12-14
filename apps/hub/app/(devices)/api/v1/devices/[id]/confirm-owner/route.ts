// POST /api/v1/devices/:id/confirm-owner: served by the devices contract (packages/hub-api/src/devices.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/devices/{id}/confirm-owner');
export const POST = handler;
