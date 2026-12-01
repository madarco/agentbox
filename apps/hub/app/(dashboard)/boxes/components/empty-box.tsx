import type { ReactNode } from 'react';
import { Px } from '@/components/pixel';
import type { SpriteName } from '@/components/pixel-sprites';

/**
 * An empty state: an idle pixel box (or the sprite named in `px`) over the
 * message. The default box is drawn in the faint grey, light included.
 */
export function EmptyBox({ children, px }: { children: ReactNode; px?: SpriteName }) {
  return (
    <div className="flex flex-col items-center rounded-xl border border-dashed border-border px-6 py-12 text-center text-sm text-muted-foreground">
      <Px
        name={px ?? 'box'}
        u={4}
        className="mb-4"
        style={px ? undefined : { '--c': 'var(--faint)', '--led': 'var(--faint)' }}
      />
      {children}
    </div>
  );
}
