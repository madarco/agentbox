import { BENCH_OG_SIZE, PROVIDER_OG_ALT } from '@/lib/bench/og';
import {
  providerParams,
  providerRouteImage,
  type ProviderParams,
} from '@/lib/bench/provider-route';

// Prerendered from the same daily cache as the page: a crawler never runs the rollup.
export const revalidate = 86_400;
export const dynamicParams = false;
export const generateStaticParams = providerParams;

export const alt = PROVIDER_OG_ALT;
export const size = BENCH_OG_SIZE;
export const contentType = 'image/png';

export default function Image(p: ProviderParams) {
  return providerRouteImage(p, 'all');
}
