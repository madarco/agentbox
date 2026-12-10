// The six provider routes (/bench/<provider>, /users, /lab, and their images)
// are thin: each calls one of these with its source.
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { BENCH_PROVIDER_IDS, isBenchProviderId } from '@agentbox/usage-view';
import { ProviderPage } from '@/components/bench/provider-page';
import { loadBench } from './load';
import { providerMetadata } from './meta';
import { renderProviderOg } from './og';
import { providerView, providerViews } from './provider';
import type { BenchSource } from './view';

export type ProviderParams = { params: Promise<{ provider: string }> };

export const providerParams = () => BENCH_PROVIDER_IDS.map((provider) => ({ provider }));

export async function providerRouteMetadata(
  { params }: ProviderParams,
  source: BenchSource,
): Promise<Metadata> {
  const { provider } = await params;
  return isBenchProviderId(provider) ? providerMetadata(provider, source) : {};
}

export async function providerRoutePage({ params }: ProviderParams, source: BenchSource) {
  const { provider } = await params;
  if (!isBenchProviderId(provider)) notFound();
  const bench = await loadBench(source);
  const views = providerViews(bench, source);
  return (
    <ProviderPage
      id={provider}
      view={views.find((v) => v.id === provider)!}
      views={views}
      window={bench}
      rankings={bench?.rankings ?? null}
    />
  );
}

export async function providerRouteImage({ params }: ProviderParams, source: BenchSource) {
  const { provider } = await params;
  if (!isBenchProviderId(provider)) notFound();
  const bench = await loadBench(source);
  return renderProviderOg(providerView(bench, provider, source), bench?.rankings ?? null);
}
