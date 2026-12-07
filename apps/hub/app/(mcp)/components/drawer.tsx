'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { Icons } from '@/components/icons';

/** A panel from the right edge, over a dimmed page. Escape or a backdrop click closes it. */
export function Drawer({
  title,
  subtitle,
  onClose,
  children,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const downOnBackdrop = useRef(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A modal opened from the drawer handles its own Escape first.
      if (e.key === 'Escape' && !document.querySelector('[role="dialog"][aria-modal="true"]')) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div
      className="anim-fade fixed inset-0 z-40 bg-black/40"
      onMouseDown={(e) => {
        downOnBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && downOnBackdrop.current) onClose();
        downOnBackdrop.current = false;
      }}
    >
      <aside
        role="complementary"
        aria-label="MCP server"
        className="absolute inset-y-0 right-0 flex w-full max-w-[560px] flex-col border-l border-border bg-card shadow-[0_0_60px_-20px_rgba(20,24,30,.5)]"
      >
        <div className="flex items-start gap-3 border-b border-border/70 px-5 py-4">
          <div className="min-w-0 flex-1">
            <div className="truncate text-base font-semibold tracking-tight">{title}</div>
            {subtitle ? (
              <div className="mt-1 truncate font-mono text-xs text-muted-foreground">
                {subtitle}
              </div>
            ) : null}
          </div>
          <button
            className="grid h-7 w-7 flex-none cursor-pointer place-items-center rounded-md border-0 bg-transparent text-[var(--faint)] hover:bg-secondary hover:text-foreground"
            onClick={onClose}
            aria-label="Close"
          >
            <Icons.x style={{ width: 15, height: 15 }} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-10">{children}</div>
      </aside>
    </div>
  );
}

export function DrawerSection({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mt-5">
      <div className="mb-2 flex items-center gap-2">
        <span className="eyebrow">{title}</span>
        {action ? <span className="ml-auto">{action}</span> : null}
      </div>
      {children}
    </section>
  );
}
