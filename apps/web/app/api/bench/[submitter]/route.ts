import { handleBenchDelete } from '@/lib/bench/post';
import { db } from '@/lib/share/store';

export const runtime = 'nodejs';

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ submitter: string }> },
): Promise<Response> {
  const { submitter } = await params;
  return handleBenchDelete(req, submitter, { sql: db(), ipSalt: process.env.BENCH_IP_SALT });
}
