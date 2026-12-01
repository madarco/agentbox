'use client';

import type { ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

// Wraps a disabled control so the reason surfaces on hover, instantly (the
// Tooltip defaults to 0 delay). The trigger is a span because Button's
// `disabled:pointer-events-none` would swallow the hover on the button itself.
// Focusable, so keyboard and touch reach the reason too.
export function DisabledTip({ reason, children }: { reason: string | null; children: ReactNode }) {
  if (!reason) return <>{children}</>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="cursor-not-allowed" tabIndex={0}>
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent>{reason}</TooltipContent>
    </Tooltip>
  );
}
