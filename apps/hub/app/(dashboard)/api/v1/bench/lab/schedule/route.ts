// GET /api/v1/bench/lab/schedule — the lab benchmark schedule
//     (docs/bench-lab-plan.md, Phase 2): `{schedule, at, since, nextRunAt,
//     lastRunAt, lastRunId, lastError}`. `schedule` is `off`, `daily` or
//     `monthly`, `at` the UTC hour.
// PUT /api/v1/bench/lab/schedule `{schedule, at?}` — write `bench.lab.schedule`
//     (and `bench.lab.at`) to the hub machine's GLOBAL config, as
//     `agentbox config set --global` does. The hub reads it every few minutes:
//     no restart. The first scheduled run is the first slot after the change,
//     never at once. Answers the new schedule view.
import { homedir } from 'node:os';
import { setConfigValues } from '@agentbox/config';
import { fail, ok } from '../../../lib/envelope';
import { readJson } from '../../../lib/validate';
import { lab } from '../_lab';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SCHEDULES = new Set(['off', 'daily', 'monthly']);

export async function GET(): Promise<Response> {
  const l = lab();
  if (!l.ok) return l.res;
  const s = l.s;
  return ok(await s.scheduleView());
}

export async function PUT(req: Request): Promise<Response> {
  const l = lab();
  if (!l.ok) return l.res;
  const s = l.s;
  const body = await readJson(req);
  if (!body.ok) return fail('invalid_request', body.message);
  const v = body.value as { schedule?: unknown; at?: unknown } | null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    return fail('invalid_request', 'body must be an object');
  }
  for (const k of Object.keys(v)) {
    if (k !== 'schedule' && k !== 'at') return fail('invalid_request', `unknown field ${k}`);
  }
  if (typeof v.schedule !== 'string' || !SCHEDULES.has(v.schedule)) {
    return fail('invalid_request', 'schedule must be "off", "daily" or "monthly"');
  }
  if (
    v.at !== undefined &&
    (typeof v.at !== 'number' || !Number.isInteger(v.at) || v.at < 0 || v.at > 23)
  ) {
    return fail('invalid_request', 'at must be a UTC hour from 0 to 23');
  }
  try {
    // One write: the hub never reads a schedule paired with an hour nobody set.
    await setConfigValues(
      'global',
      [
        { key: 'bench.lab.schedule', value: v.schedule },
        ...(v.at !== undefined ? [{ key: 'bench.lab.at', value: v.at }] : []),
      ],
      homedir(),
    );
  } catch (e) {
    return fail(
      'internal',
      `the schedule could not be written: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return ok(await s.scheduleView());
}
