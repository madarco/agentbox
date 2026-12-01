import { restRoute } from '@/lib/orpc-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handler = restRoute('/settings/git-accounts/{host}/{login}');
export const DELETE = handler;
