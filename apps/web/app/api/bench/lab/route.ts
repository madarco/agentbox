import { handleLabPost } from '@/lib/bench/lab';
import { db } from '@/lib/share/store';

export const runtime = 'nodejs';

export function POST(req: Request): Promise<Response> {
  return handleLabPost(req, {
    sql: db(),
    token: process.env.BENCH_LAB_TOKEN,
    tokenNext: process.env.BENCH_LAB_TOKEN_NEXT,
  });
}
