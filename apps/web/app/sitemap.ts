import type { MetadataRoute } from 'next';
import { BENCH_PROVIDER_IDS } from '@agentbox/usage-view';
import { BENCH_SOURCES, benchHref, providerHref } from '@/lib/bench/meta';
import { SITE } from '@/lib/site';
import { source } from '@/lib/source';

/** Every bench page: /bench and each provider page, in each source view. */
const BENCH_PATHS = BENCH_SOURCES.flatMap((source) => [
  benchHref(source),
  ...BENCH_PROVIDER_IDS.map((id) => providerHref(id, source)),
]);

export default function sitemap(): MetadataRoute.Sitemap {
  const url = (path: string) => `${SITE.url}${path}`;
  return [
    { url: url('/'), changeFrequency: 'weekly', priority: 1 },
    ...source.getPages().map((page) => ({
      url: url(page.url),
      changeFrequency: 'weekly' as const,
      priority: page.url === '/docs' ? 0.8 : 0.6,
    })),
    ...BENCH_PATHS.map((path) => ({
      url: url(path),
      changeFrequency: 'daily' as const,
      priority: path === '/bench' ? 0.8 : 0.6,
    })),
  ];
}
