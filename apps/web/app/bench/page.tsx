import { BenchPage, benchMetadata } from './bench-page';

// Rebuilt at most once a day; a lab post also rebuilds it (`app/api/bench/lab`).
export const revalidate = 86_400;
export const metadata = benchMetadata('all');

export default function Page() {
  return <BenchPage source="all" />;
}
