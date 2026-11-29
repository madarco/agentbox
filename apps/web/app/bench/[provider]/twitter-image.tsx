import { providerParams } from '@/lib/bench/provider-route';

export { default, alt, size, contentType } from './opengraph-image';

// Segment config cannot be re-exported: Next reads it from this file.
export const revalidate = 86_400;
export const dynamicParams = false;
export const generateStaticParams = providerParams;
