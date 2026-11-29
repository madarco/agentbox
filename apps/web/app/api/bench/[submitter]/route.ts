import { handleBenchDelete } from '@/lib/bench/post';
import { db } from '@/lib/share/store';
import { revalidateBench } from '../revalidate';

export const runtime = 'nodejs';

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ submitter: string }> },
): Promise<Response> {
  const { submitter } = await params;
  return handleBenchDelete(req, submitter, { sql: db(), onChanged: revalidateBench });
}
