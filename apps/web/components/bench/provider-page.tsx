import Link from 'next/link';
import type { ReactNode } from 'react';
import {
  BENCH_MIN_SUBMITTERS,
  DEFAULT_SIZE,
  EUR_USD,
  PRICES_CHECKED,
  benchProvider,
  providerPriceTable,
  type BenchProviderId,
  type Fact,
  type FactSource,
} from '@agentbox/usage-view';
import { BenchProviderLogo, BenchRanking } from '@agentbox/usage-view/react';
import { int, mbps, ms, noPrice, place, rate, score, usdHour, usdMonth } from '@/lib/bench/format';
import { BENCH_SOURCES, SOURCE_LABEL, benchHref, providerHref } from '@/lib/bench/meta';
import { sourceLine, type PlaceRow, type ProviderView } from '@/lib/bench/provider';
import type { BenchSource, BenchView } from '@/lib/bench/view';
import { ComparisonTable } from './comparison-table';

// The body of /bench/<provider>. Takes its data as props so the per-source
// views (/bench/<provider>/users and /lab, after the source switch lands) can
// render the same page from a filtered view.

const dash = <span className="text-fd-muted-foreground">-</span>;

function Section({
  id,
  title,
  lede,
  children,
}: {
  id: string;
  title: string;
  lede?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className="mt-12 scroll-mt-6">
      <h2 className="text-xl font-semibold tracking-tight text-fd-foreground">{title}</h2>
      {lede ? <p className="mt-1 max-w-[760px] text-sm text-fd-muted-foreground">{lede}</p> : null}
      <div className="mt-4">{children}</div>
    </section>
  );
}

function Table({
  head,
  children,
  minWidth = 720,
}: {
  head: ReactNode[];
  children: ReactNode;
  minWidth?: number;
}) {
  return (
    <div className="overflow-x-auto rounded-lg border border-fd-border bg-fd-card">
      <table className="w-full border-collapse text-sm" style={{ minWidth }}>
        <thead>
          <tr className="border-b border-fd-border text-left text-[12px] text-fd-muted-foreground">
            {head.map((h, i) => (
              <th key={i} className="px-3 py-2 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="[&>tr:last-child]:border-0 [&>tr]:border-b [&>tr]:border-fd-border">
          {children}
        </tbody>
      </table>
    </div>
  );
}

const Td = ({ children, mono }: { children: ReactNode; mono?: boolean }) => (
  <td className={`px-3 py-2 align-top ${mono ? 'font-mono text-[13px] tabular-nums' : ''}`}>
    {children}
  </td>
);

const Small = ({ children }: { children: ReactNode }) => (
  <span className="block font-mono text-[11px] text-fd-muted-foreground">{children}</span>
);

function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-fd-border px-4 py-6 text-sm text-fd-muted-foreground">
      {children}
    </div>
  );
}

/** Every size AgentBox offers, the per-region lists included (hetzner's US and Singapore lines). */
function sizesOffered(id: BenchProviderId): string {
  const p = benchProvider(id);
  const keys = new Set<string>(p.sizes.map((s) => s.key));
  for (const r of p.regions as ReadonlyArray<{ sizes?: ReadonlyArray<{ key: string }> }>) {
    for (const s of r.sizes ?? []) keys.add(s.key);
  }
  const list = [...keys].map((k) => k || 'unlimited').join(', ');
  if (p.sizeHint) return list ? `${list} (default), or ${p.sizeHint}` : p.sizeHint;
  if (list) return list;
  return p.kind === 'local' || id === 'remote-docker' ? 'Your machine' : 'Fixed by the platform';
}

function SourceLink({ source }: { source: FactSource }) {
  return (
    <a
      href={source.url}
      className="font-mono text-[11px] text-fd-muted-foreground underline underline-offset-2 hover:text-fd-foreground"
      rel="noreferrer"
    >
      {source.label}
    </a>
  );
}

// ── headline ──

function Stat({ label, value, note }: { label: string; value: string | null; note: string }) {
  return (
    <div className="rounded-lg border border-fd-border bg-fd-card px-4 py-3">
      <div className="text-[12.5px] text-fd-muted-foreground">{label}</div>
      <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-fd-foreground">
        {value ?? <span className="text-fd-muted-foreground">-</span>}
      </div>
      <div className="mt-0.5 text-[12px] text-fd-muted-foreground">{note}</div>
    </div>
  );
}

function Headline({ v }: { v: ProviderView }) {
  const at = (h: { size: string | null; location: string | null } | null) =>
    h ? place(v.id, h.size, h.location) : 'no data yet';
  const def = DEFAULT_SIZE[v.id];
  return (
    <div className="mt-8 grid grid-cols-2 gap-3 md:grid-cols-4">
      <Stat
        label="Median boot"
        value={v.headline.boot ? ms(v.headline.boot.value) : null}
        note={at(v.headline.boot)}
      />
      <Stat
        label="CPU score"
        value={v.headline.cpu ? score(v.headline.cpu.value) : null}
        note={at(v.headline.cpu)}
      />
      <Stat
        label="Disk write"
        value={v.headline.io ? mbps(v.headline.io.value) : null}
        note={at(v.headline.io)}
      />
      <Stat
        label="List price"
        value={v.price ? usdHour(v.price.usdPerHour) : noPrice(v.id).value}
        note={v.price ? `${def ?? v.price.size}, busy` : noPrice(v.id).note}
      />
    </div>
  );
}

// ── data ──

function PlaceTable({ provider, rows }: { provider: string; rows: PlaceRow[] }) {
  return (
    <Table
      head={[
        'Size · location',
        'Boot p50',
        'Boot p90',
        'Failures',
        'CPU score',
        'Disk write · read',
        'Price',
        'Samples',
      ]}
      minWidth={880}
    >
      {rows.map((r) => (
        <tr key={`${r.size}|${r.location}`}>
          <Td mono>{place(provider, r.size, r.location)}</Td>
          <Td mono>{r.boot ? ms(r.boot.p50) : dash}</Td>
          <Td mono>{r.boot ? ms(r.boot.p90) : dash}</Td>
          <Td mono>{r.boot ? rate(r.boot.failureRate) : dash}</Td>
          <Td mono>{r.cpu ? score(r.cpu.p50) : dash}</Td>
          <Td mono>
            {r.io ? (
              <>
                {mbps(r.io.writeP50)}
                {r.io.readP50 !== null ? <Small>read {mbps(r.io.readP50)}</Small> : null}
              </>
            ) : (
              dash
            )}
          </Td>
          <Td mono>{r.price ? usdHour(r.price.usdPerHour) : dash}</Td>
          <Td>
            <span className="font-mono text-[12px] text-fd-muted-foreground">
              {[
                r.boot ? `${int(r.boot.creates)} creates` : null,
                r.cpu || r.io
                  ? `${int(Math.max(r.cpu?.boxes ?? 0, r.io?.boxes ?? 0))} boxes`
                  : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
            <Small>{sourceLine([r.sources.boot, r.sources.machines])}</Small>
          </Td>
        </tr>
      ))}
    </Table>
  );
}

function ModelTable({ v }: { v: ProviderView }) {
  return (
    <Table
      head={['Model', 'Location', 'Tokens/s p50', 'API errors per turn', 'Samples']}
      minWidth={640}
    >
      {v.models.map((m) => (
        <tr key={`${m.agent}|${m.model}|${m.location}`}>
          <Td>
            <span className="font-mono text-[13px]">{m.model}</span>{' '}
            <span className="text-fd-muted-foreground">({m.agent})</span>
          </Td>
          <Td mono>{m.location ?? dash}</Td>
          <Td mono>{m.tpsP50 !== null ? Math.round(m.tpsP50) : dash}</Td>
          <Td mono>{rate(m.errorRate)}</Td>
          <Td>
            <span className="font-mono text-[12px] text-fd-muted-foreground">
              {int(m.turns)} turns
            </span>
            <Small>{sourceLine([m.sources])}</Small>
          </Td>
        </tr>
      ))}
    </Table>
  );
}

// ── capabilities ──

const yes = (b: boolean | null) => (b ? 'Yes' : 'No');

function CapabilitiesTable({ id }: { id: BenchProviderId }) {
  const p = benchProvider(id);
  const c = p.capabilities;
  const code: Array<[string, string]> = [
    [
      'Checkpoints',
      c.checkpoints
        ? c.checkpointReboots
          ? 'Yes, the box reboots to capture'
          : 'Yes, no reboot'
        : 'No',
    ],
    ['SSH', yes(c.ssh)],
    ['Docker in the box', yes(c.dind)],
    ['Desktop over VNC', yes(c.vnc)],
    [
      'Pause',
      c.pauseSemantics === 'freeze'
        ? 'Freezes the running box'
        : c.pauseSemantics === 'stop'
          ? 'Stops the box, the disk stays'
          : 'Not documented',
    ],
    ['Inbound firewall per box', yes(c.inbound)],
    // Only where the code declares one; the session cap row below covers the rest.
    ...(c.timeoutModel
      ? ([
          [
            'Session timeout',
            c.timeoutModel === 'inactivity' ? 'After inactivity' : 'Fixed lifetime',
          ],
        ] as Array<[string, string]>)
      : []),
    [
      'Size applies',
      !p.sizes.length && !p.sizeHint
        ? 'No size to pick'
        : p.sizeAppliesAt === 'bake'
          ? 'When the base is baked'
          : 'At each create',
    ],
    ['Sizes offered', sizesOffered(id)],
    ['Locations offered', p.regions.length ? p.regions.map((r) => r.key).join(', ') : '-'],
  ];
  const f = p.facts;
  const overlay: Array<[string, Fact]> = [
    ['Base image', f.bake],
    ['Preview URLs', f.preview],
    ['Exposed ports', f.ports],
    ['Session cap', f.session],
    ['Storage', f.storage],
    ['Root access', f.root],
    ...(f.region ? ([['Region', f.region]] as Array<[string, Fact]>) : []),
  ];
  return (
    <Table head={['', 'Value', 'Source']} minWidth={560}>
      {code.map(([k, v]) => (
        <tr key={k}>
          <Td>{k}</Td>
          <Td>{v}</Td>
          <Td>
            {p.plugin ? (
              <SourceLink
                source={{ label: `${p.plugin.package} ${p.plugin.version}`, url: p.plugin.url }}
              />
            ) : (
              <span className="font-mono text-[11px] text-fd-muted-foreground">AgentBox code</span>
            )}
          </Td>
        </tr>
      ))}
      {overlay.map(([k, fact]) => (
        <tr key={k}>
          <Td>{k}</Td>
          <Td>{fact.value}</Td>
          <Td>
            <SourceLink source={fact.source} />
          </Td>
        </tr>
      ))}
    </Table>
  );
}

// ── costs ──

function Costs({ v }: { v: ProviderView }) {
  const p = benchProvider(v.id);
  const table = providerPriceTable(v.id);
  return (
    <>
      <p className="max-w-[760px] text-sm leading-6 text-fd-foreground">
        {p.billing.model} <SourceLink source={p.billing.source} />
      </p>
      {v.price ? (
        <p className="mt-2 max-w-[760px] text-sm leading-6 text-fd-foreground">
          A box of the default size ({v.price.size}) costs {usdHour(v.price.usdPerHour)} busy
          {v.price.idleUsdPerHour !== undefined
            ? `, ${usdHour(v.price.idleUsdPerHour)} idle`
            : ', the same idle'}
          . Running all month: {usdMonth(v.price.usdPerHour)}.
        </p>
      ) : null}
      {table ? (
        <div className="mt-4">
          <Table
            head={[
              'Size',
              ...table.locations.map((l) => l ?? 'Busy'),
              ...(table.rows.some((r) => r.prices[0]?.idleUsdPerHour !== undefined)
                ? ['Idle']
                : []),
            ]}
            minWidth={table.locations.length > 2 ? 720 : 420}
          >
            {table.rows.map((r) => (
              <tr key={r.size}>
                <Td>
                  <span className="font-mono text-[13px]">{r.size}</span>
                  <Small>
                    {r.label.startsWith(`${r.size} - `)
                      ? r.label.slice(r.size.length + 3)
                      : r.label}
                  </Small>
                </Td>
                {r.prices.map((pr, i) => (
                  <Td key={i} mono>
                    {pr ? usdHour(pr.usdPerHour) : dash}
                  </Td>
                ))}
                {r.prices[0]?.idleUsdPerHour !== undefined ? (
                  <Td mono>{usdHour(r.prices[0].idleUsdPerHour)}</Td>
                ) : null}
              </tr>
            ))}
          </Table>
          <p className="mt-2 text-[12px] text-fd-muted-foreground">
            List prices in USD per hour, checked {PRICES_CHECKED}
            {v.id === 'hetzner' ? `, EUR converted at ${EUR_USD}` : ''}. No credits, free tiers,
            discounts or taxes.
            {v.id === 'hetzner' ? ' A dash means AgentBox does not offer the size there.' : ''}
          </p>
        </div>
      ) : null}
    </>
  );
}

// ── page ──

function SourceSwitch({ id, current }: { id: string; current: BenchSource }) {
  return (
    <nav
      aria-label="Data source"
      className="mt-6 inline-flex rounded-lg border border-fd-border bg-fd-card p-0.5 text-[13px]"
    >
      {BENCH_SOURCES.map((s) => (
        <Link
          key={s}
          href={providerHref(id, s)}
          aria-current={s === current ? 'page' : undefined}
          className={`rounded-md px-3 py-1.5 sm:px-4 ${
            s === current
              ? 'bg-fd-primary font-semibold text-fd-primary-foreground'
              : 'text-fd-muted-foreground hover:text-fd-foreground'
          }`}
        >
          {SOURCE_LABEL[s]}
        </Link>
      ))}
    </nav>
  );
}

/** Which days the numbers cover, per source the page reads. */
function windowLine(
  source: BenchSource,
  w: Pick<BenchView, 'sinceDay' | 'untilDay' | 'lab'> | null,
) {
  if (!w) return null;
  const users = `user data ${w.sinceDay} to ${w.untilDay}`;
  const lab = `lab ${w.lab.sinceDay} to ${w.lab.untilDay}, ${int(w.lab.runs)} run${w.lab.runs === 1 ? '' : 's'}`;
  const parts = source === 'users' ? [users] : source === 'lab' ? [lab] : [users, lab];
  return `${parts.join(' · ')} (UTC). `;
}

const SHOWS_ONCE =
  BENCH_MIN_SUBMITTERS > 1
    ? `shows once ${BENCH_MIN_SUBMITTERS} hubs report it on the same day`
    : 'shows as soon as a hub reports it';

const RULE: Record<BenchSource, string> = {
  all: `A user-data row ${SHOWS_ONCE}. Lab rows come from our own scheduled runs. Each row says which.`,
  users: `From AgentBox hubs that share anonymous numbers. A row ${SHOWS_ONCE}.`,
  lab: 'From our own scheduled lab runs, short-lived boxes measured the same way as user boxes.',
};

function EmptyData({ name, source }: { name: string; source: BenchSource }) {
  return (
    <Empty>
      <p className="font-medium text-fd-foreground">No {name} numbers yet.</p>
      <p className="mt-1">
        {source === 'lab' ? (
          <>Rows appear here once a lab run covers {name}.</>
        ) : (
          <>
            {source === 'all'
              ? 'Rows appear here once a lab run covers it, or once '
              : 'Rows appear here once '}
            {BENCH_MIN_SUBMITTERS > 1 ? `${BENCH_MIN_SUBMITTERS} hubs share` : 'a hub shares'} numbers
            for the same size and location. Share yours
            with <code>agentbox config set --global bench.share on</code>.
          </>
        )}
      </p>
    </Empty>
  );
}

export function ProviderPage({
  id,
  view,
  views,
  window,
  rankings,
}: {
  id: BenchProviderId;
  view: ProviderView;
  views: readonly ProviderView[];
  window: Pick<BenchView, 'sinceDay' | 'untilDay' | 'lab'> | null;
  rankings: BenchView['rankings'] | null;
}) {
  const p = benchProvider(id);
  const source = view.source;
  return (
    <div className="mx-auto w-full max-w-[1240px] px-4 pb-20 pt-6 sm:px-6">
      <div className="flex items-center justify-between gap-4 font-mono text-[13px] text-fd-muted-foreground">
        <Link href={benchHref(source)} className="flex items-center gap-2 hover:text-fd-foreground">
          <img src="/logo.svg" alt="" width={16} height={16} className="dark:invert" />
          Sandbox benchmark
        </Link>
        <Link href={`${benchHref(source)}#methodology`} className="hover:text-fd-foreground">
          methodology
        </Link>
      </div>
      <h1 className="mt-10 flex items-center gap-4 text-4xl font-semibold tracking-tight text-fd-foreground sm:text-5xl">
        <BenchProviderLogo id={id} name={p.name} size={52} />
        {p.name}
      </h1>
      <p className="mt-3 max-w-[760px] text-lg text-fd-muted-foreground">{p.tagline}</p>
      {p.plugin ? (
        <p className="mt-3 text-sm text-fd-muted-foreground">
          <span className="rounded-full border border-fd-border px-2 py-0.5 text-[12px]">
            Community plugin
          </span>{' '}
          Maintained outside AgentBox, installed with{' '}
          <code>agentbox plugin add {p.plugin.package}</code>.{' '}
          <a href={p.plugin.url} className="underline underline-offset-2" rel="noreferrer">
            {p.plugin.package} on npm
          </a>
        </p>
      ) : null}
      <SourceSwitch id={id} current={source} />
      <Headline v={view} />
      {rankings ? (
        <BenchRanking
          rankings={rankings}
          focus={id}
          className="mt-6"
          barRule="Each bar is one size: the provider's default size where it has data, else its busiest size and location."
          emptyNote="No provider has numbers for this metric here yet."
        />
      ) : null}
      <div className="mt-8 max-w-[760px] space-y-3 text-[15px] leading-7 text-fd-foreground">
        <p>{p.description[0]}</p>
        <p>{p.description[1]}</p>
        <p>
          <Link
            href={`/docs/${id === 'docker' ? 'local-docker' : id}`}
            className="text-fd-primary underline underline-offset-2"
          >
            Set up {p.name} in AgentBox
          </Link>
        </p>
      </div>

      <Section
        id="data"
        title="By size and location"
        lede={`${windowLine(source, window) ?? ''}${RULE[source]}`}
      >
        {view.rows.length ? (
          <PlaceTable provider={id} rows={view.rows} />
        ) : (
          <EmptyData name={p.name} source={source} />
        )}
      </Section>

      <Section
        id="models"
        title="Agent throughput and API errors"
        lede="Output tokens per second over turns of 200 or more output tokens, and model API errors per turn, retried ones included."
      >
        {view.models.length ? (
          <ModelTable v={view} />
        ) : (
          <Empty>No model numbers for {p.name} yet.</Empty>
        )}
      </Section>

      <Section
        id="capabilities"
        title="Capabilities"
        lede={
          p.plugin
            ? `The first rows come from the plugin's published package, version ${p.plugin.version}. The rest are kept by hand, each with its source.`
            : 'The first rows come from the provider table in the AgentBox code. The rest are kept by hand, each with its source.'
        }
      >
        <CapabilitiesTable id={id} />
      </Section>

      <Section id="costs" title="Costs">
        <Costs v={view} />
      </Section>

      <Section id="compare" title="Other providers">
        <ComparisonTable views={views} current={id} />
      </Section>
    </div>
  );
}
