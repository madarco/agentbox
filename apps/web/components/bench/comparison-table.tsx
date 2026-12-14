import Link from 'next/link';
import { benchProviderName, pluginOf } from '@agentbox/usage-view';
import { BenchProviderLogo } from '@agentbox/usage-view/react';
import { mbps, ms, noPrice, score, usdHour } from '@/lib/bench/format';
import { providerHref } from '@/lib/bench/meta';
import { sourceLine, type ProviderView } from '@/lib/bench/provider';

/**
 * Provider, boot p50, CPU, disk and price, one row per provider, each linking
 * to its page for the same source. Shared by /bench (all three views) and the
 * provider pages, where `current` marks the page's own provider.
 */
export function ComparisonTable({
  views,
  current,
}: {
  views: readonly ProviderView[];
  current?: string;
}) {
  return (
    <div className="overflow-x-auto rounded-lg border border-fd-border bg-fd-card">
      <table className="w-full min-w-[640px] border-collapse text-sm">
        <thead>
          <tr className="border-b border-fd-border text-left text-[12px] text-fd-muted-foreground">
            <th className="px-3 py-2 font-medium">Provider</th>
            <th className="px-3 py-2 font-medium">Boot p50</th>
            <th className="px-3 py-2 font-medium">CPU score</th>
            <th className="px-3 py-2 font-medium">Disk write</th>
            <th className="px-3 py-2 font-medium">List price</th>
            <th className="px-3 py-2 font-medium">Data</th>
          </tr>
        </thead>
        <tbody className="[&>tr:last-child]:border-0 [&>tr]:border-b [&>tr]:border-fd-border">
          {views.map((v) => {
            const here = v.id === current;
            const dash = <span className="text-fd-muted-foreground">-</span>;
            return (
              <tr key={v.id} className={here ? 'bg-fd-accent/40' : undefined}>
                <td className="px-3 py-2">
                  <span className="flex items-center gap-2">
                    <BenchProviderLogo id={v.id} name={benchProviderName(v.id)} size={22} />
                    {here ? (
                      <span className="font-medium text-fd-foreground">
                        {benchProviderName(v.id)}
                      </span>
                    ) : (
                      <Link
                        href={providerHref(v.id, v.source)}
                        className="font-medium text-fd-primary underline-offset-2 hover:underline"
                      >
                        {benchProviderName(v.id)}
                      </Link>
                    )}
                    {pluginOf(v.id) ? (
                      <span className="text-[12px] text-fd-muted-foreground">plugin</span>
                    ) : null}
                  </span>
                </td>
                <td className="px-3 py-2 font-mono text-[13px] tabular-nums">
                  {v.headline.boot ? ms(v.headline.boot.value) : dash}
                </td>
                <td className="px-3 py-2 font-mono text-[13px] tabular-nums">
                  {v.headline.cpu ? score(v.headline.cpu.value) : dash}
                </td>
                <td className="px-3 py-2 font-mono text-[13px] tabular-nums">
                  {v.headline.io ? mbps(v.headline.io.value) : dash}
                </td>
                <td className="px-3 py-2 font-mono text-[13px] tabular-nums">
                  {v.price ? (
                    usdHour(v.price.usdPerHour)
                  ) : (
                    <span className="font-sans text-fd-muted-foreground">
                      {noPrice(v.id).value === 'Own machine' ? 'your machine' : 'no list price'}
                    </span>
                  )}
                </td>
                <td className="px-3 py-2 font-mono text-[12px] text-fd-muted-foreground">
                  {sourceLine(v.sources) ?? 'no data yet'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
