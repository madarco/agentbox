// Routes a /api/v1/perf/* or /api/v1/bench/lab/* request to its App-Router
// handler the way Next would, so a test exercises the real route modules
// without a Next runtime.
import * as boot from '../app/(benchmarks)/api/v1/perf/boot/route';
import * as boxes from '../app/(benchmarks)/api/v1/perf/boxes/route';
import * as ranking from '../app/(benchmarks)/api/v1/perf/ranking/route';
import * as throughput from '../app/(benchmarks)/api/v1/perf/throughput/route';
import * as turns from '../app/(benchmarks)/api/v1/perf/turns/route';
import * as share from '../app/(benchmarks)/api/v1/perf/share/route';
import * as preview from '../app/(benchmarks)/api/v1/perf/share/preview/route';
import * as send from '../app/(benchmarks)/api/v1/perf/share/send/route';
import * as runs from '../app/(benchmarks)/api/v1/bench/lab/runs/route';
import * as schedule from '../app/(benchmarks)/api/v1/bench/lab/schedule/route';
import * as token from '../app/(benchmarks)/api/v1/bench/lab/token/route';
import * as run from '../app/(benchmarks)/api/v1/bench/lab/runs/[id]/route';
import * as cancel from '../app/(benchmarks)/api/v1/bench/lab/runs/[id]/cancel/route';
import * as runSend from '../app/(benchmarks)/api/v1/bench/lab/runs/[id]/send/route';

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => unknown;

const STATIC: Record<string, Record<string, unknown>> = {
  '/api/v1/perf/boot': boot,
  '/api/v1/perf/boxes': boxes,
  '/api/v1/perf/ranking': ranking,
  '/api/v1/perf/throughput': throughput,
  '/api/v1/perf/turns': turns,
  '/api/v1/perf/share': share,
  '/api/v1/perf/share/preview': preview,
  '/api/v1/perf/share/send': send,
  '/api/v1/bench/lab/runs': runs,
  '/api/v1/bench/lab/schedule': schedule,
  '/api/v1/bench/lab/token': token,
};

export async function dispatchBenchmarks(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  let mod = STATIC[path];
  let params: Record<string, string> = {};
  const m = /^\/api\/v1\/bench\/lab\/runs\/([^/]+)(\/cancel|\/send)?$/.exec(path);
  if (!mod && m) {
    mod = m[2] === '/cancel' ? cancel : m[2] === '/send' ? runSend : run;
    params = { id: decodeURIComponent(m[1]!) };
  }
  const handler = mod?.[req.method] as Handler | undefined;
  if (!handler) return new Response(null, { status: 405 });
  return (await handler(req, { params: Promise.resolve(params) })) as Response;
}
