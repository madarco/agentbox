export { default, alt, size, contentType } from './opengraph-image';

// Segment config cannot be re-exported: Next reads it from this file.
export const revalidate = 86_400;
