import Link from 'next/link';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import {
  BENCH_MIN_SUBMITTERS,
  EUR_USD,
  PRICE_SOURCES,
  PRICES_CHECKED,
  benchProviderName,
  sizeLabel,
  sourcesLabel,
  type BenchSources,
} from '@agentbox/usage-view';
import { BenchProviderLogo, BenchRanking } from '@agentbox/usage-view/react';
import { ComparisonTable } from '@/components/bench/comparison-table';
import { loadBench } from '@/lib/bench/load';
import { benchTwitter } from '@/lib/bench/meta';
import { providerViews } from '@/lib/bench/provider';
import type { BenchSource, BootCell, ResourceCell, Spread, TurnCell } from '@/lib/bench/view';
import { BENCH_WINDOW_DAYS } from '@/lib/bench/view';

// The one view behind /bench (all), /bench/users and /bench/lab. Each route is
// prerendered and rebuilt at most once a day; user data comes from closed days
// only and a user post never rebuilds a page, so two versions never differ by
// one hub's submission. A lab post rebuilds /bench and /bench/lab (lab data has
// no hub to protect, and user cells are thresholded before they meet it).

const TITLE = 'Sandbox benchmark';

const VIEWS: Record<BenchSource, { href: string; label: string; title: string; lede: string }> = {
  all: {
    href: '/bench',
    label: 'All data',
    title: TITLE,
    lede: 'Dev sandboxes ranked on real use and on our own scheduled lab runs. Every bar and row says where its numbers come from.',
  },
  users: {
    href: '/bench/users',
    label: 'User data',
    title: `${TITLE}: user data`,
    lede: 'Dev sandboxes ranked on real use: anonymous, opt-in numbers from AgentBox hubs.',
  },
  lab: {
    href: '/bench/lab',
    label: 'Lab',
    title: `${TITLE}: lab runs`,
    lede: 'Dev sandboxes ranked on our own scheduled lab runs: short-lived boxes across providers, sizes and locations, measured the same way as user boxes.',
  },
};

const DESCRIPTION: Record<BenchSource, string> = {
  all: 'Performance of dev sandboxes from opt-in user data and AgentBox lab runs: boot time, failure rate, agent tokens/s, model API errors and resource pressure, by provider, size and location.',
  users:
    'Live, anonymous, opt-in performance of dev sandboxes measured while people use them: boot time, failure rate, agent tokens/s, model API errors and resource pressure, by provider, size and location.',
  lab: 'Performance of dev sandboxes from AgentBox lab runs, short-lived boxes created on a schedule across providers, sizes and locations: boot time, failures, CPU and disk speed, agent tokens/s.',
};

export function benchMetadata(source: BenchSource): Metadata {
  const v = VIEWS[source];
  return {
    title: v.title,
    description: DESCRIPTION[source],
    alternates: { canonical: v.href },
    openGraph: { type: 'website', title: v.title, description: DESCRIPTION[source], url: v.href },
    twitter: benchTwitter(v.title, DESCRIPTION[source]),
  };
}

// ── formatting ──

function ms(v: number): string {
  if (v < 1000) return `${Math.round(v)} ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)} s`;
  return `${(v / 60_000).toFixed(1)} min`;
}
const pct = (v: number): string => `${v < 10 ? v.toFixed(1) : Math.round(v)}%`;
const rate = (v: number): string => (v === 0 ? '0%' : v < 0.001 ? '<0.1%' : pct(v * 100));
const int = (v: number): string => v.toLocaleString('en-US');
const tps = (v: number): string => `${Math.round(v)}`;
const place = (c: { provider: string; size?: string | null; location: string | null }): string =>
  [sizeLabel(c.provider, c.size ?? null), c.location].filter(Boolean).join(' · ') || '-';

const OTHER_LABEL: Record<string, string> = { host: 'Host (no sandbox)', other: 'Other' };
const providerName = (p: string): string =>
  Object.hasOwn(OTHER_LABEL, p) ? OTHER_LABEL[p]! : benchProviderName(p);

// ── marks ──

/**
 * A thin p10-p90 range with a p50 tick, on a scale shared by its column. The
 * numbers are always printed beside it; the title repeats them on hover.
 */
function RangeBar({
  s,
  max,
  fmt,
  label,
}: {
  s: Spread;
  max: number;
  fmt: (v: number) => string;
  label: string;
}) {
  const at = (v: number): number => Math.min(100, Math.max(0, (v / max) * 100));
  const left = at(s.p10);
  const width = Math.max(1.5, at(s.p90) - left);
  return (
    <div
      className="relative h-3 w-full min-w-[96px]"
      title={`${label}: p10 ${fmt(s.p10)}, p50 ${fmt(s.p50)}, p90 ${fmt(s.p90)}`}
      role="img"
      aria-label={`${label}: p10 ${fmt(s.p10)}, median ${fmt(s.p50)}, p90 ${fmt(s.p90)}`}
    >
      <div className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-fd-border" />
      <div
        className="absolute top-1/2 h-[4px] -translate-y-1/2 rounded-full bg-fd-primary opacity-45"
        style={{ left: `${left}%`, width: `${width}%` }}
      />
      <div
        className="absolute top-0 h-3 w-[3px] -translate-x-1/2 rounded-full bg-fd-primary ring-2 ring-fd-card"
        style={{ left: `${at(s.p50)}%` }}
      />
    </div>
  );
}

/** A share of 100%, as one thin bar on a fixed 0-max scale. */
function RateBar({ v, max, label }: { v: number; max: number; label: string }) {
  const w = max > 0 ? Math.min(100, (v / max) * 100) : 0;
  return (
    <div className="relative h-3 w-full min-w-[72px]" title={`${label}: ${rate(v)}`} aria-hidden>
      <div className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-fd-border" />
      {v > 0 && (
        <div
          className="absolute left-0 top-1/2 h-[6px] -translate-y-1/2 rounded-r-[4px] bg-fd-primary"
          style={{ width: `${Math.max(1.5, w)}%` }}
        />
      )}
    </div>
  );
}

const maxOf = (vals: Array<number | null | undefined>, floor: number): number =>
  Math.max(floor, ...vals.filter((v): v is number => typeof v === 'number'));

// ── layout pieces ──

function Section({
  id,
  title,
  lede,
  children,
}: {
  id: string;
  title: string;
  lede: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className="mt-12 scroll-mt-6">
      <h2 className="text-xl font-semibold tracking-tight text-fd-foreground">{title}</h2>
      <p className="mt-1 max-w-[760px] text-sm text-fd-muted-foreground">{lede}</p>
      <div className="mt-4">{children}</div>
    </section>
  );
}

function Table({ head, children }: { head: ReactNode[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-fd-border bg-fd-card">
      <table className="w-full min-w-[720px] border-collapse text-sm">
        <thead>
          <tr className="border-b border-fd-border text-left text-[12px] text-fd-muted-foreground">
            {head.map((h, i) => (
              <th key={i} className="px-3 py-2 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

const Td = ({ children, mono }: { children: ReactNode; mono?: boolean }) => (
  <td className={`px-3 py-2 align-middle ${mono ? 'font-mono text-[13px] tabular-nums' : ''}`}>
    {children}
  </td>
);

/**
 * A provider's rows read as one group: its logo and name on the first row only, and a
 * rule above the group rather than between its rows.
 */
function groups<T extends { provider: string }>(cells: readonly T[]): Array<[T, boolean]> {
  return cells.map((c, i) => [c, i === 0 || cells[i - 1]!.provider !== c.provider]);
}

function Row({ first, children }: { first: boolean; children: ReactNode }) {
  return <tr className={first ? 'border-t border-fd-border first:border-t-0' : ''}>{children}</tr>;
}

function ProviderCell({ id, first }: { id: string; first: boolean }) {
  return (
    <td className="px-3 py-2 align-middle">
      {first ? (
        <span className="flex items-center gap-2 whitespace-nowrap font-medium text-fd-foreground">
          <BenchProviderLogo id={id} name={providerName(id)} size={22} />
          {providerName(id)}
        </span>
      ) : null}
    </td>
  );
}

const Muted = ({ children }: { children: ReactNode }) => (
  <span className="text-fd-muted-foreground">{children}</span>
);

/** A row's samples and where they come from: `12 creates`, then `lab 8 · user data 4 (3 hubs)`. */
function Samples({ n, unit, sources }: { n: number; unit: string; sources: BenchSources }) {
  const parts = [
    sources.lab ? `lab ${int(sources.lab.samples)}` : null,
    sources.users ? `user data ${int(sources.users.samples)} (${sources.users.hubs} hubs)` : null,
  ].filter(Boolean);
  return (
    <span className="block font-mono text-[12px] tabular-nums text-fd-muted-foreground">
      <span className="text-fd-foreground">
        {int(n)} {unit}
      </span>
      <span className="block whitespace-nowrap text-[11px]" title={sourcesLabel(sources)}>
        {parts.join(' · ')}
      </span>
    </span>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-fd-border px-4 py-6 text-sm text-fd-muted-foreground">
      {children}
    </div>
  );
}

// ── sections ──

function BootTable({ cells }: { cells: BootCell[] }) {
  const max = maxOf(
    cells.map((c) => c.boot?.p90),
    10_000,
  );
  return (
    <Table
      head={[
        'Provider',
        'Size · location',
        'Boot p10-p90',
        'Median',
        'p90',
        'Slowest steps (median)',
        'Source · samples',
      ]}
    >
      {groups(cells).map(([c, first]) => (
        <Row key={`${c.provider}|${c.size}|${c.location}`} first={first}>
          <ProviderCell id={c.provider} first={first} />
          <Td mono>{place(c)}</Td>
          <Td>
            {c.boot ? (
              <RangeBar s={c.boot} max={max} fmt={ms} label="Boot time" />
            ) : (
              <Muted>-</Muted>
            )}
          </Td>
          <Td mono>{c.boot ? ms(c.boot.p50) : '-'}</Td>
          <Td mono>{c.boot ? ms(c.boot.p90) : '-'}</Td>
          <Td>
            <span className="font-mono text-[12px] text-fd-muted-foreground">
              {[...c.steps]
                .sort((a, b) => b.p50 - a.p50)
                .slice(0, 3)
                .map((s) => `${s.step} ${ms(s.p50)}`)
                .join(' · ') || '-'}
            </span>
          </Td>
          <Td>
            <Samples n={c.creates} unit="creates" sources={c.sources} />
          </Td>
        </Row>
      ))}
    </Table>
  );
}

function FailureTable({ cells }: { cells: BootCell[] }) {
  const max = maxOf(
    cells.map((c) => c.failureRate),
    0.1,
  );
  return (
    <Table
      head={['Provider', 'Size · location', 'Failure rate', '', 'By category', 'Source · samples']}
    >
      {groups(cells).map(([c, first]) => (
        <Row key={`${c.provider}|${c.size}|${c.location}`} first={first}>
          <ProviderCell id={c.provider} first={first} />
          <Td mono>{place(c)}</Td>
          <Td>
            <RateBar v={c.failureRate} max={max} label="Create failure rate" />
          </Td>
          <Td mono>{rate(c.failureRate)}</Td>
          <Td>
            <span className="font-mono text-[12px] text-fd-muted-foreground">
              {c.failedBy.map((f) => `${f.category} ${int(f.n)}`).join(' · ') || 'none'}
            </span>
          </Td>
          <Td>
            <Samples n={c.creates} unit="creates" sources={c.sources} />
          </Td>
        </Row>
      ))}
    </Table>
  );
}

function TurnTable({ cells }: { cells: TurnCell[] }) {
  const max = maxOf(
    cells.map((c) => c.tps?.p90),
    100,
  );
  return (
    <Table head={['Model', 'Where', 'Tokens/s p10-p90', 'Median', 'TTFT', 'Source · samples']}>
      {cells.map((c) => (
        <tr
          key={`${c.agent}|${c.model}|${c.provider}|${c.location}`}
          className="border-t border-fd-border first:border-t-0"
        >
          <Td>
            <span className="font-mono text-[13px]">{c.model}</span> <Muted>({c.agent})</Muted>
          </Td>
          <Td>
            <span className="flex items-center gap-2 whitespace-nowrap">
              <BenchProviderLogo id={c.provider} name={providerName(c.provider)} size={18} />
              {providerName(c.provider)} <Muted>{c.location ?? ''}</Muted>
            </span>
          </Td>
          <Td>
            {c.tps ? (
              <RangeBar s={c.tps} max={max} fmt={tps} label="Output tokens/s" />
            ) : (
              <Muted>-</Muted>
            )}
          </Td>
          <Td mono>{c.tps ? tps(c.tps.p50) : '-'}</Td>
          <Td mono>{c.ttftP50 !== null ? ms(c.ttftP50) : <Muted>-</Muted>}</Td>
          <Td>
            <Samples n={c.measured} unit="turns" sources={c.sources} />
          </Td>
        </tr>
      ))}
    </Table>
  );
}

function ErrorTable({ cells }: { cells: TurnCell[] }) {
  const max = maxOf(
    cells.map((c) => c.errorRate),
    0.05,
  );
  return (
    <Table
      head={[
        'Model',
        'Where',
        'Errors per turn',
        '',
        'Throttled',
        'By category',
        'Source · samples',
      ]}
    >
      {cells.map((c) => (
        <tr
          key={`${c.agent}|${c.model}|${c.provider}|${c.location}`}
          className="border-t border-fd-border first:border-t-0"
        >
          <Td>
            <span className="font-mono text-[13px]">{c.model}</span>
          </Td>
          <Td>
            <span className="flex items-center gap-2 whitespace-nowrap">
              <BenchProviderLogo id={c.provider} name={providerName(c.provider)} size={18} />
              {providerName(c.provider)} <Muted>{c.location ?? ''}</Muted>
            </span>
          </Td>
          <Td>
            <RateBar v={c.errorRate} max={max} label="Model API errors per turn" />
          </Td>
          <Td mono>{rate(c.errorRate)}</Td>
          <Td mono>{rate(c.throttleRate)}</Td>
          <Td>
            <span className="font-mono text-[12px] text-fd-muted-foreground">
              {c.errorsBy.map((e) => `${e.category} ${int(e.n)}`).join(' · ') || 'none'}
            </span>
          </Td>
          <Td>
            <Samples n={c.turns} unit="turns" sources={c.sources} />
          </Td>
        </tr>
      ))}
    </Table>
  );
}

const STATE_LABEL = { agent: 'agent working', idle: 'idle', boot: 'booting' } as const;

function ResourceTable({ cells }: { cells: ResourceCell[] }) {
  const max = maxOf(
    cells.flatMap((c) => [c.steal?.p90, c.throttle?.p90, c.psiCpu?.p90, c.psiIo?.p90]),
    5,
  );
  const cell = (s: Spread | null, label: string) =>
    s ? (
      <div className="flex items-center gap-2">
        <RangeBar s={s} max={max} fmt={pct} label={label} />
        <span className="w-12 shrink-0 text-right font-mono text-[12px] tabular-nums">
          {pct(s.p50)}
        </span>
      </div>
    ) : (
      <Muted>n/a</Muted>
    );
  return (
    <Table
      head={[
        'Provider',
        'Size · location',
        'State',
        'CPU steal',
        'cgroup throttled',
        'PSI cpu',
        'PSI io',
        'Source · samples',
      ]}
    >
      {groups(cells).map(([c, first]) => (
        <Row key={`${c.provider}|${c.size}|${c.location}|${c.state}`} first={first}>
          <ProviderCell id={c.provider} first={first} />
          <Td mono>{place(c)}</Td>
          <Td>{STATE_LABEL[c.state]}</Td>
          <Td>{cell(c.steal, 'CPU steal %')}</Td>
          <Td>{cell(c.throttle, 'Throttled periods %')}</Td>
          <Td>{cell(c.psiCpu, 'PSI cpu some %')}</Td>
          <Td>{cell(c.psiIo, 'PSI io some %')}</Td>
          <Td>
            <Samples n={c.minutes} unit="min" sources={c.sources} />
          </Td>
        </Row>
      ))}
    </Table>
  );
}

function Methodology() {
  return (
    <section
      id="methodology"
      className="mt-14 max-w-[760px] scroll-mt-6 text-sm leading-6 text-fd-foreground"
    >
      <h2 className="text-xl font-semibold tracking-tight">Methodology</h2>
      <h3 className="mt-5 font-semibold">Two sources</h3>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>
          <b>User data</b>: numbers from AgentBox hubs whose owners opted in, measured while people
          use their boxes. Shown only where {MIN_HUBS} contributed (below), over
          the {BENCH_WINDOW_DAYS} most recent closed days.
        </li>
        <li>
          <b>Lab</b>: runs AgentBox schedules itself. A control box creates short-lived boxes across
          a matrix of providers, sizes and locations, measures each one exactly as a user box is
          measured (create steps, work score, disk probe, one short claude turn) and destroys it.
          Lab boxes live for minutes and run from one control box&apos;s network; the agent turns of
          the Docker cell come from that one machine. Lab data needs no threshold and is read over
          the {BENCH_WINDOW_DAYS} days ending today, so a run shows as soon as it arrives.
        </li>
      </ul>
      <p className="mt-2">
        <Link href="/bench" className="text-fd-primary underline underline-offset-2">
          All data
        </Link>{' '}
        adds a lab cell to the user-data cell of the same provider, size and location only after the
        user data has passed its threshold, so the difference between the pages never shows a row
        that did not pass. Every bar and row says which source its numbers come from (
        <code>lab</code>, <code>user data</code> or <code>lab + user data</code>) and how many
        samples each has. See{' '}
        <Link href="/bench/users" className="text-fd-primary underline underline-offset-2">
          user data only
        </Link>{' '}
        or{' '}
        <Link href="/bench/lab" className="text-fd-primary underline underline-offset-2">
          lab only
        </Link>
        .
      </p>
      <h3 className="mt-5 font-semibold">What is measured</h3>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>
          <b>Boot time</b>: every step of a box create (image, provision, workspace seed,
          credentials, bootstrap, agent start, ...), timed by the hub that ran it. The total is the
          sum of the steps, without a browser re-login (a person&apos;s wait).
        </li>
        <li>
          <b>Failure rate</b>: failed creates over all creates, by error category (capacity, quota,
          auth, network, timeout, image, provider 5xx, ...). Failures caused by the user&apos;s own
          configuration (a size or location that does not exist) are left out.
        </li>
        <li>
          <b>Tokens/s</b>: output tokens over generation time per model turn, read from the
          agent&apos;s own transcript, over turns of 200 or more output tokens. Time to first token
          only where the agent records it (codex).
        </li>
        <li>
          <b>Model API errors</b>: rate limits, overloaded, server errors, connection errors and
          timeouts per turn, retried ones included. &quot;Throttled&quot; is rate-limit plus
          overloaded. A subscription&apos;s own usage limit is counted as <code>plan-limit</code>,
          not as throttling.
        </li>
        <li>
          <b>CPU speed</b>: once a box is idle, it times a fixed single-thread kernel (sha256 over
          256 MiB) at the lowest priority: the work score, about 1000 for one modern server core.
          The ranking shows the median box&apos;s score.
        </li>
        <li>
          <b>I/O speed</b>: once per box boot, after the work score, when the boot tasks are done
          and the box is idle (lowest CPU and I/O priority, never on the 15-second cadence, stopped
          if the agent starts working), the box writes 64 MiB of non-repeating data to a scratch
          file on the workspace&apos;s filesystem and fsyncs it, then reads it back with{' '}
          <code>O_DIRECT</code> so the page cache cannot answer, and deletes it. It runs again only
          when a later work score moves by more than 20% (other hardware). Where no scratch
          directory shares the workspace&apos;s disk, the box skips the probe rather than write into
          the repo. The bar is the write: with fsync it is what a build or a <code>git</code>{' '}
          checkout waits on, and every filesystem reports it. The read is in the readout above the
          chart; where the filesystem refuses <code>O_DIRECT</code> it is left out rather than
          measured through the cache.
        </li>
        <li>
          <b>Cost</b>: the list price of one box of the size on the bar (the busiest size the hubs
          ran on that provider that has a public price, at its location), per hour, fully busy, from
          the providers&apos; public pricing pages (checked {PRICES_CHECKED}; Hetzner&apos;s EUR
          prices at {EUR_USD} USD). List price, not what anyone paid: no credits, free tiers,
          discounts or taxes. Docker and remote Docker run on your own machine and have no price.
          Vercel bills CPU only while it works, so an idle Vercel box costs less (in the readout).
          Sizes off the providers&apos; public lists are never priced.
          <ul className="mt-1 list-[circle] space-y-0.5 pl-5 text-fd-muted-foreground">
            {PRICE_SOURCES.map((p) => (
              <li key={p.provider}>
                <a href={p.url} className="underline underline-offset-2" rel="noreferrer">
                  {p.provider}
                </a>
                : {p.note}
              </li>
            ))}
          </ul>
        </li>
        <li>
          <b>Resource pressure</b>: an in-box sampler reads <code>/proc/stat</code> (steal), cgroup{' '}
          <code>cpu.stat</code> (throttled periods) and PSI every 15 seconds; the table shows the
          spread of per-minute averages, split by what the box was doing (booting, agent working,
          idle). PSI is not available on every provider.
        </li>
      </ul>
      <h3 className="mt-5 font-semibold">The opt-in (user data)</h3>
      <p className="mt-2">
        Nothing is sent unless the hub&apos;s owner sets <code>bench.share: on</code> (off by
        default). Once a day the hub posts the previous complete days it has not sent yet; the
        preview route <code>GET /api/v1/perf/share/preview</code> returns the exact JSON first, and{' '}
        <code>DELETE /api/v1/perf/share</code> deletes everything that hub sent.{' '}
        <Link href="/docs/benchmark" className="text-fd-primary underline underline-offset-2">
          Details in the docs
        </Link>
        .
      </p>
      <h3 className="mt-5 font-semibold">What a submission contains</h3>
      <p className="mt-2">
        Per UTC day: counts and histograms over fixed buckets, keyed by provider, size, location,
        agent, model and a CPU work-score bucket, plus one work score and one disk probe per box. A
        random submitter id that changes every month, used only to replace a day that is sent again.
        No box, project, repo, branch, session, host or user names, no ids, no paths and no time
        finer than the day. Model ids are cut to their public family and version.
      </p>
      <h3 className="mt-5 font-semibold">How user data is shown</h3>
      <p className="mt-2">
        {BENCH_WINDOW_DAYS} closed days, merged: days the site no longer takes submissions for
        (older than a week), so the page, rebuilt once a day and when a lab run arrives, never
        changes by one hub&apos;s post. Percentiles are read from the bucketed histograms, so they
        are approximate.{' '}
        {BENCH_MIN_SUBMITTERS > 1 ? (
          <>
            A day counts toward a row only when at least {BENCH_MIN_SUBMITTERS} distinct hubs, from{' '}
            {BENCH_MIN_SUBMITTERS} distinct network addresses, contributed to it that day (IPv6
            counted per /48).
          </>
        ) : (
          <>
            While few hubs share, a day counts toward a row as soon as one hub contributed to it, so
            a row can show a single hub&apos;s numbers.
          </>
        )} Each network address weighs at most one busy hub per row
        and day, however many submitter ids and rows it sends: 100 creates, 5000 turns, ten box-days
        of minutes, 20 boxes (an honest hub stays under these). One address also feeds at most 200
        distinct rows a day. Every bar of the ranking is one size and location, so its numbers are
        never a mix of sizes: the provider&apos;s default size where it has data, else its busiest.
        Sizes, locations and models outside the providers&apos; public lists show as
        &quot;other&quot;. Numbers come from real use, not a fixed workload: compare like with like
        (same model, same state) and mind the sample counts.
      </p>
      <h3 className="mt-5 font-semibold">What is left</h3>
      <p className="mt-2">
        The opt-in is anonymous, so the site cannot tell a real hub from a made-up one.{' '}
        {BENCH_MIN_SUBMITTERS > 1 ? (
          <>
            Someone with two or three network addresses (cheap: a cloud VM or an IPv6 tunnel each)
            can still unlock a row alone, or send {BENCH_MIN_SUBMITTERS - 1} fake hubs beside one
            real one and learn that hub&apos;s day from the result;
          </>
        ) : (
          <>While the threshold is one hub, a row can be one hub&apos;s day, shown as it is;</>
        )}{' '}
        many addresses can move a row, each as one capped hub. A
        real hub that deletes its submissions changes days the page already showed, at the next
        rebuild. The thresholds and caps make abuse expensive; they do not make it impossible.
      </p>
    </section>
  );
}

function SourceSwitch({ current }: { current: BenchSource }) {
  return (
    <nav
      aria-label="Data source"
      className="mt-6 inline-flex rounded-lg border border-fd-border bg-fd-card p-0.5 text-[13px]"
    >
      {(Object.keys(VIEWS) as BenchSource[]).map((s) => (
        <Link
          key={s}
          href={VIEWS[s].href}
          aria-current={s === current ? 'page' : undefined}
          className={`rounded-md px-3 py-1.5 sm:px-4 ${
            s === current
              ? 'bg-fd-primary font-semibold text-fd-primary-foreground'
              : 'text-fd-muted-foreground hover:text-fd-foreground'
          }`}
        >
          {VIEWS[s].label}
        </Link>
      ))}
    </nav>
  );
}

const plural = (n: number, one: string, many = `${one}s`): string =>
  `${int(n)} ${n === 1 ? one : many}`;
const MIN_HUBS = plural(BENCH_MIN_SUBMITTERS, 'hub');

export async function BenchPage({ source }: { source: BenchSource }) {
  const view = await loadBench(source);
  const empty =
    !view ||
    (view.boot.length === 0 &&
      view.turns.length === 0 &&
      view.resources.length === 0 &&
      Object.values(view.rankings).every((r) => r.bars.length === 0));
  const none =
    source === 'lab'
      ? 'No lab run in this window yet.'
      : source === 'users'
        ? `No provider has enough hubs yet.`
        : 'No lab run and no provider with enough hubs yet.';
  const waiting = (n: number): string =>
    source === 'all'
      ? `${plural(n, 'more provider')} with user data still ${n === 1 ? 'waits' : 'wait'} for ${MIN_HUBS}.`
      : `${plural(n, 'more provider')} hidden until ${MIN_HUBS} contribute.`;
  return (
    <div className="mx-auto w-full max-w-[1240px] px-4 pb-20 pt-6 sm:px-6">
      <div className="flex items-center justify-between gap-4 font-mono text-[13px] text-fd-muted-foreground">
        <Link href="/" className="flex items-center gap-2 hover:text-fd-foreground">
          <img src="/logo.svg" alt="" width={16} height={16} className="dark:invert" />
          AgentBox
        </Link>
        <Link href="#methodology" className="hover:text-fd-foreground">
          methodology
        </Link>
      </div>
      <h1 className="mt-10 text-4xl font-semibold tracking-tight text-fd-foreground sm:text-5xl">
        {TITLE}
      </h1>
      <p className="mt-3 max-w-[760px] text-lg text-fd-muted-foreground">{VIEWS[source].lede}</p>
      <SourceSwitch current={source} />
      {view ? (
        <BenchRanking
          rankings={view.rankings}
          minSubmitters={view.minSubmitters}
          className="mt-8"
          winners
          barRule="Each bar is one size: the provider's default size where it has data, else its busiest size and location."
          emptyNote={none}
          hiddenNotes={Object.fromEntries(
            Object.values(view.rankings).map((r) => [
              r.metric,
              r.metric === 'cost' && source !== 'users'
                ? `${plural(r.hidden, 'more provider')} with user data ${r.hidden === 1 ? 'has' : 'have'} no priced size from ${MIN_HUBS} yet.`
                : waiting(r.hidden),
            ]),
          )}
        />
      ) : null}

      {empty ? (
        <div className="mt-10">
          <Empty>
            <p className="font-medium text-fd-foreground">No data to show yet.</p>
            <p className="mt-1">
              {source === 'lab'
                ? 'Lab runs appear here once AgentBox has run its first scheduled matrix.'
                : `A user-data row appears once ${BENCH_MIN_SUBMITTERS > 1 ? `at least ${MIN_HUBS} have` : 'a hub has'} sent numbers for it.`}
              {source !== 'lab' && view && view.hidden > 0
                ? ` ${plural(view.hidden, 'row is', 'rows are')} waiting for more hubs.`
                : ''}{' '}
              {source !== 'lab' ? (
                <>
                  Turn it on for your hub with{' '}
                  <code>agentbox config set --global bench.share on</code>.
                </>
              ) : null}
            </p>
          </Empty>
        </div>
      ) : (
        <>
          <p className="mt-10 font-mono text-[12px] text-fd-muted-foreground">
            {source !== 'lab' ? `user data ${view.sinceDay} to ${view.untilDay}` : null}
            {source === 'all' ? ' · ' : null}
            {source !== 'users'
              ? `lab ${view.lab.sinceDay} to ${view.lab.untilDay}, ${plural(view.lab.runs, 'run')}`
              : null}{' '}
            (UTC), the detail behind the ranking
          </p>
          <Section
            id="boot"
            title="Boot time"
            lede="Successful creates, from the first step to the agent ready. The bar spans p10 to p90; the tick is the median."
          >
            {view.boot.length ? <BootTable cells={view.boot} /> : <Empty>{none}</Empty>}
          </Section>
          <Section
            id="failures"
            title="Create failure rate"
            lede="Failed creates over all creates, without failures caused by the user's own configuration."
          >
            {view.boot.length ? <FailureTable cells={view.boot} /> : <Empty>{none}</Empty>}
          </Section>
          <Section
            id="throughput"
            title="Agent throughput"
            lede="Output tokens per second of generation, turns of 200+ output tokens. Compare one model across places to see whether a provider's egress is slowed down."
          >
            {view.turns.length ? <TurnTable cells={view.turns} /> : <Empty>{none}</Empty>}
          </Section>
          <Section
            id="errors"
            title="Model API errors"
            lede="Errors per turn, retried ones included. Throttled = rate-limit + overloaded."
          >
            {view.turns.length ? <ErrorTable cells={view.turns} /> : <Empty>{none}</Empty>}
          </Section>
          <Section
            id="resources"
            title="Resource pressure"
            lede="Spread of per-minute averages: CPU steal (VMs), cgroup throttled periods (containers) and PSI 'some' pressure, by what the box was doing."
          >
            {view.resources.length ? (
              <ResourceTable cells={view.resources} />
            ) : (
              <Empty>{none}</Empty>
            )}
          </Section>
          {view.hidden > 0 && (
            <p className="mt-6 text-sm text-fd-muted-foreground">
              {plural(view.hidden, 'more user-data row')} hidden until {MIN_HUBS}{' '}
              contribute.
            </p>
          )}
        </>
      )}
      <Section
        id="providers"
        title="Providers"
        lede="The headline numbers of each provider at its default size, and its list price. Each provider's page has its numbers by size and location, its capabilities and its costs."
      >
        <ComparisonTable views={providerViews(view, source)} />
      </Section>
      <Methodology />
    </div>
  );
}
