import { handleBenchPost } from '@/lib/bench/post';
import { db } from '@/lib/share/store';
import { revalidateBench } from './revalidate';

export const runtime = 'nodejs';

export function POST(req: Request): Promise<Response> {
  return handleBenchPost(req, {
    sql: db(),
    ipSalt: process.env.SHARE_IP_SALT,
    onChanged: revalidateBench,
  });
}
