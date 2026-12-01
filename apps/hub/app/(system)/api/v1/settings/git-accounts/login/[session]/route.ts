import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/settings/git-accounts/login/{session}');
export const GET = handler;
export const DELETE = handler;
