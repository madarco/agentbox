// PUT    /api/v1/skills/{name} — store a version: raw gzip tarball body, metadata
//        in the `X-AgentBox-Skill-Meta` header (base64 JSON: sha256 tree hash,
//        description, size, files, source). Streamed straight into custody,
//        capped by AGENTBOX_CUSTODY_MAX_BLOB_BYTES.
//        Under the skill's `auto` policy the version becomes current and every
//        running box behind on it syncs; under `manual` it waits as pending.
//        A skipped name (`/api/v1/skill-skips`) is refused with 409: this is how
//        a PC uploads (the TUI, the automatic first seed). A new skill belongs
//        to the caller's person (a device's owner); another person's skill, or
//        a team skill from a non-admin, is refused with 409.
// PATCH and DELETE: served by the skills contract (packages/hub-api/src/skills.ts).
// PUT stays a plain handler: its body is a tarball stream, not JSON.
import { Readable } from 'node:stream';
import { backendOrNull } from '@/lib/api-state';
import { fail, ok } from '@/lib/envelope';
import { CUSTODY_UNAVAILABLE, failFromSkills } from '@/app/(skills)/lib/http';
import { importSkill, parseImportMeta } from '@/app/(skills)/lib/skills';
import { assertNotSkipped } from '@/app/(skills)/lib/skill-skips';
import { skillWriterOf } from '@/app/(skills)/lib/skill-owners';
import { restRoute } from '@/lib/orpc-handlers';
import { requireOrg } from '@/lib/request-scope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SKILL_META_HEADER = 'x-agentbox-skill-meta';

export async function PUT(
  req: Request,
  ctx: { params: Promise<{ name: string }> },
): Promise<Response> {
  const store = globalThis.__AGENTBOX_HUB_CUSTODY;
  if (!store) return fail('backend_unavailable', CUSTODY_UNAVAILABLE);
  const { name } = await ctx.params;
  const rawMeta = req.headers.get(SKILL_META_HEADER);
  if (!rawMeta) return fail('invalid_request', `missing ${SKILL_META_HEADER} header`);
  if (!req.body) return fail('invalid_request', 'expected a tarball request body');
  try {
    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(rawMeta, 'base64').toString('utf8'));
    } catch {
      return fail('invalid_request', `${SKILL_META_HEADER} must be base64-encoded JSON`);
    }
    const meta = parseImportMeta(decoded);
    await assertNotSkipped(store, [name]);
    // DOM ReadableStream → node stream; the same bridge the custody blob route uses.
    const webBody = req.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>;
    // The declared length: a body that arrives shorter (or longer) is refused
    // rather than stored as a version, whatever cut it on the way.
    const cl = req.headers.get('content-length')?.trim();
    const declared = cl ? Number(cl) : NaN;
    const result = await importSkill(store, {
      name,
      meta,
      body: Readable.fromWeb(webBody),
      writer: skillWriterOf(requireOrg(req)),
      ...(Number.isSafeInteger(declared) && declared >= 0 ? { expectedBytes: declared } : {}),
      ...(globalThis.__AGENTBOX_HUB_CUSTODY_MAX_BLOB_BYTES !== undefined
        ? { maxBytes: globalThis.__AGENTBOX_HUB_CUSTODY_MAX_BLOB_BYTES }
        : {}),
    });
    if (result.currentChanged) backendOrNull()?.skillsChanged([name]);
    else if (result.blobReplaced) backendOrNull()?.skillsRepaired([name]);
    return ok(result);
  } catch (err) {
    return failFromSkills(err, 'skill import failed');
  }
}

const handler = restRoute('/skills/{name}');
export const PATCH = handler;
export const DELETE = handler;
