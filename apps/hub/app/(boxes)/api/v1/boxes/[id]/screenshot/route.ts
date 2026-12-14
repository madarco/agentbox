// GET /api/v1/boxes/:id/screenshot — a PNG of the box's native window on the
// hub's Mac (vz-macos, vz-omarchy). Bytes, so a plain route rather than a
// contract procedure (documented in app/(boxes)/lib/openapi.ts).
import { boxVisibleTo } from '@/app/(boxes)/lib/plain-guard';
import { backendOrNull } from '@/lib/api-state';
import { fail, failFromAction } from '@/lib/envelope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await ctx.params;
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'this hub has no box backend');
  if (!(await boxVisibleTo(req, backend, id))) return fail('not_found', `box ${id} not found`);
  const res = await backend.screenshot(id);
  if (!res.ok) return failFromAction(res.error);
  return new Response(new Uint8Array(res.png), {
    headers: {
      'content-type': 'image/png',
      'content-length': String(res.png.length),
      'cache-control': 'no-store',
    },
  });
}
