import type { ReactNode } from 'react';

export default function BenchLayout({ children }: { children: ReactNode }) {
  return <main className="flex-1 bg-fd-background">{children}</main>;
}
