// POST /api/v1/boxes/:id/exec — run one command in a remote-docker box this hub
// owns, for a computer that cannot dial the box's engine (a `docker:hub` box
// reached from a PC that did not deploy this control box). `{cmd, user?, cwd?,
// env?, timeoutMs?}` -> `{exitCode, stdout, stderr}`. Owner only, like attach.
import { boxShellGate } from '@/app/(boxes)/lib/box-shell-route';
import { fail, failFromAction, ok } from '@/lib/envelope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_TIMEOUT_MS = 30 * 60 * 1000;

function stringRecord(v: unknown): Record<string, string> | undefined | null {
  if (v === undefined) return undefined;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return null;
    out[k] = val;
  }
  return out;
}

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await ctx.params;
  const gate = await boxShellGate(req, id);
  if (gate instanceof Response) return gate;
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return fail('invalid_request', 'body is not valid JSON');
  }
  const { cmd, user, cwd, timeoutMs } = body;
  const env = stringRecord(body.env);
  if (typeof cmd !== 'string' || cmd.length === 0) {
    return fail('invalid_request', 'cmd must be a non-empty string');
  }
  if (
    (user !== undefined && (typeof user !== 'string' || !/^[a-z_][a-z0-9_-]*$/.test(user))) ||
    (cwd !== undefined && (typeof cwd !== 'string' || !cwd.startsWith('/'))) ||
    (timeoutMs !== undefined &&
      (typeof timeoutMs !== 'number' || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS)) ||
    env === null
  ) {
    return fail(
      'invalid_request',
      'user must be a user name, cwd an absolute path, timeoutMs a positive number of ms, env a map of strings',
    );
  }
  const res = await gate.backend.execInBox(id, {
    cmd,
    ...(typeof user === 'string' ? { user } : {}),
    ...(typeof cwd === 'string' ? { cwd } : {}),
    ...(env ? { env } : {}),
    ...(typeof timeoutMs === 'number' ? { timeoutMs } : {}),
  });
  if (!res.ok) return failFromAction(res.error);
  return ok({ exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr });
}
