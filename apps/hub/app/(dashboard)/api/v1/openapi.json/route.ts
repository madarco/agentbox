// GET /api/v1/openapi.json — the OpenAPI 3.1 spec (public; proxy.ts allowlists it):
// the hand-written document, with the paths the contract serves generated from it.
import { servedOpenApi } from '@/lib/orpc-openapi';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  return Response.json(await servedOpenApi());
}
