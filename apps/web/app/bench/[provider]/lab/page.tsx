import {
  providerParams,
  providerRouteMetadata,
  providerRoutePage,
  type ProviderParams,
} from '@/lib/bench/provider-route';

// At most once a day; a lab post also rebuilds it.
export const revalidate = 86_400;
export const dynamicParams = false;
export const generateStaticParams = providerParams;

export const generateMetadata = (p: ProviderParams) => providerRouteMetadata(p, 'lab');

export default function Page(p: ProviderParams) {
  return providerRoutePage(p, 'lab');
}
