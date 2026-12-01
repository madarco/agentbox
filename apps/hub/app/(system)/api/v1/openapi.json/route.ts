// GET /api/v1/openapi.json — the OpenAPI 3.1 document, generated from the contract
// (public; proxy.ts allowlists it).
import { servedOpenApi } from '@/lib/orpc-openapi';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  return Response.json(await servedOpenApi());
}
