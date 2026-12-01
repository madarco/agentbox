import { bodyRoute } from '@/app/(workspaces)/lib/rest';
import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = restRoute('/workspaces');
export const POST = bodyRoute('/workspaces');
