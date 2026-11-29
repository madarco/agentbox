import { handleBenchPost } from '@/lib/bench/post';
import { db } from '@/lib/share/store';

export const runtime = 'nodejs';

export function POST(req: Request): Promise<Response> {
  return handleBenchPost(req, { sql: db(), ipSalt: process.env.BENCH_IP_SALT });
}
