// PATCH /api/v1/devices/:id: served by the devices contract (packages/hub-api/src/devices.ts).
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/devices/{id}');
export const PATCH = handler;
