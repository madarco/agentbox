import type { Metadata } from 'next';
import { benchProvider, type BenchProviderId } from '@agentbox/usage-view';
import { SITE } from '@/lib/site';
import type { BenchSource } from './view';

// Paths and metadata for the provider pages. The OG and Twitter images come
// from each route's opengraph-image.tsx / twitter-image.tsx, which Next attaches.

export const BENCH_SOURCES: readonly BenchSource[] = ['all', 'users', 'lab'];

export const SOURCE_LABEL: Record<BenchSource, string> = {
  all: 'All data',
  users: 'User data',
  lab: 'Lab',
};

const SUFFIX: Record<BenchSource, string> = { all: '', users: '/users', lab: '/lab' };

export const benchHref = (source: BenchSource): string => `/bench${SUFFIX[source]}`;

export const providerHref = (id: string, source: BenchSource): string =>
  `/bench/${id}${SUFFIX[source]}`;

/** The share image of a provider page's users or lab view. */
export const providerOgImage = (id: string, source: Exclude<BenchSource, 'all'>): string =>
  `/bench-og/${id}/${source}.png`;

/** Kept here rather than in og.tsx so metadata does not pull in the image renderer. */
export const PROVIDER_OG_ALT =
  'A sandbox provider on the AgentBox benchmark: median boot time, CPU work score and list price';

/** The Twitter card a bench page needs: without one it inherits the site-wide card. */
export const benchTwitter = (title: string, description: string): Metadata['twitter'] => ({
  card: 'summary_large_image',
  title,
  description,
  creator: SITE.twitterCreator,
});

const FROM: Record<BenchSource, string> = {
  all: 'from opt-in user data and AgentBox lab runs',
  users: 'from opt-in user data',
  lab: 'from AgentBox lab runs',
};

export function providerMetadata(id: BenchProviderId, source: BenchSource): Metadata {
  const p = benchProvider(id);
  const title =
    source === 'all'
      ? `${p.name} sandbox benchmark`
      : `${p.name} sandbox benchmark: ${source === 'lab' ? 'lab runs' : 'user data'}`;
  const description = `${p.tagline} Boot time, CPU and disk speed, agent tokens/s and API errors by size and location ${FROM[source]}, plus capabilities and list prices.`;
  const url = providerHref(id, source);
  // /bench/<provider> has its own opengraph-image file; the two views point at
  // their prerendered image route (see app/bench-og).
  const image =
    source === 'all'
      ? null
      : { url: providerOgImage(id, source), width: 1200, height: 630, alt: PROVIDER_OG_ALT };
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: {
      type: 'website',
      siteName: SITE.name,
      title,
      description,
      url,
      ...(image ? { images: [image] } : {}),
    },
    twitter: { ...benchTwitter(title, description), ...(image ? { images: [image] } : {}) },
  };
}
