import { BenchPage, benchMetadata } from '../bench-page';

// Rebuilt at most once a day, never on a post: user data only.
export const revalidate = 86_400;
export const metadata = benchMetadata('users');

export default function Page() {
  return <BenchPage source="users" />;
}
