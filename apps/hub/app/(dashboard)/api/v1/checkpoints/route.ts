// GET|DELETE /api/v1/checkpoints — the project checkpoint STORE (docker images +
// cloud snapshot manifests) on the hub's machine. Durable project assets, so they
// live and are managed where the boxes they warm are created.
//   GET    ?project=<abs root>              — one project's checkpoints
//   GET    ?repo=<url>[&subdir=<folder>]    — the cloud checkpoints of the boxes this
//                                             hub's worker built from that repo
//   GET    ?global=1                         — every project's checkpoints
//   DELETE ?project=<abs root>&ref=<name>[&provider=<p>]
//   DELETE ?repo=<url>[&subdir=<folder>]&ref=<name>[&provider=<p>]
//   DELETE ?segment=<hash-name>&ref=<name>[&provider=<p>] — an unmatched `-g` group
// Needs the in-process host backend; the Postgres/plane path 503s.
// docs/hub-checkpoints-plan.md.
import { backendOrNull } from '../lib/backend';
import { fail, failFromAction, ok } from '../lib/envelope';
import {
  parseCheckpointProvider,
  parseCheckpointRef,
  parseCheckpointScopeQuery,
} from '../lib/validate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'hub backend unavailable (run the hub server)');
  const url = new URL(req.url);
  if (url.searchParams.get('global') === '1') {
    return ok(await backend.listCheckpoints({ global: true }));
  }
  if (!url.searchParams.get('project') && !url.searchParams.get('repo')) {
    return fail(
      'invalid_request',
      'project is required (an absolute project root), or repo (a repo URL), or pass global=1',
    );
  }
  const scope = parseCheckpointScopeQuery(url.searchParams, { allowSegment: false });
  if (!scope.ok) return fail('invalid_request', scope.message);
  try {
    return ok(await backend.listCheckpoints(scope.value));
  } catch (err) {
    return failFromAction(err instanceof Error ? err.message : String(err));
  }
}

export async function DELETE(req: Request): Promise<Response> {
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'hub backend unavailable (run the hub server)');
  const url = new URL(req.url);
  const scope = parseCheckpointScopeQuery(url.searchParams, { allowSegment: true });
  if (!scope.ok) return fail('invalid_request', scope.message);
  const ref = parseCheckpointRef(url.searchParams.get('ref'));
  if (!ref.ok) return fail('invalid_request', ref.message);
  const provider = parseCheckpointProvider(url.searchParams.get('provider'));
  if (!provider.ok) return fail('invalid_request', provider.message);
  const res = await backend.removeCheckpoint({
    ...scope.value,
    ref: ref.value,
    ...(provider.value ? { provider: provider.value } : {}),
  });
  if (!res.ok) return failFromAction(res.error);
  return ok(res);
}
