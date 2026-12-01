import { notFound } from 'next/navigation';
import { BENCH_PROVIDER_IDS, isBenchProviderId } from '@agentbox/usage-view';
import { loadBench } from '@/lib/bench/load';
import { renderProviderOg } from '@/lib/bench/og';
import { providerView } from '@/lib/bench/provider';

// The share images of /bench/<provider>/users and /lab, at
// /bench-og/<provider>/<users|lab>.png. They cannot be opengraph-image files in
// those folders: with an image route under app/bench/[provider]/users, Next 16
// prerenders /bench/users through [provider] and serves a 404 (measured).
// Prerendered from the same daily cache as the pages.
export const revalidate = 86_400;
export const dynamicParams = false;

const IMAGES = { 'users.png': 'users', 'lab.png': 'lab' } as const;

export function generateStaticParams() {
  return BENCH_PROVIDER_IDS.flatMap((provider) =>
    Object.keys(IMAGES).map((image) => ({ provider, image })),
  );
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ provider: string; image: string }> },
) {
  const { provider, image } = await params;
  const source = IMAGES[image as keyof typeof IMAGES];
  if (!isBenchProviderId(provider) || !source) notFound();
  return renderProviderOg(providerView(await loadBench(source), provider, source));
}
