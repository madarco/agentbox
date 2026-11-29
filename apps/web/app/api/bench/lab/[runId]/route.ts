import { handleLabDelete } from '@/lib/bench/lab';
import { db } from '@/lib/share/store';
import { revalidateLab } from '../revalidate';

export const runtime = 'nodejs';

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ runId: string }> },
): Promise<Response> {
  const { runId } = await params;
  return handleLabDelete(req, runId, {
    sql: db(),
    token: process.env.BENCH_LAB_TOKEN,
    tokenNext: process.env.BENCH_LAB_TOKEN_NEXT,
    onChanged: revalidateLab,
  });
}
