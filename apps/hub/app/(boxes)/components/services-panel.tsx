'use client';

import { useCallback, useEffect, useState, useTransition } from 'react';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import type { ServicesResult, ServiceView } from '@/lib/boxes/backend-types';
import type { Box } from '@/lib/boxes/types';
import { controlDenied } from '../lib/owner-view';
import { cn } from '@/lib/utils';
import { SectionLabel } from '@/components/section-label';
import { useDenied } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';

// Service states that mean "up", "warming/idle", and "broken" — drives the colour.
const UP = new Set(['ready', 'running', 'done']);
const BAD = new Set(['crashed', 'unhealthy', 'backoff', 'failed']);

type Tone = 'up' | 'bad' | 'idle';
function tone(state: string): Tone {
  if (UP.has(state)) return 'up';
  if (BAD.has(state)) return 'bad';
  return 'idle';
}
const DOT: Record<Tone, string> = {
  up: 'bg-[var(--green)]',
  bad: 'bg-[var(--red)]',
  idle: 'bg-[var(--amber)]',
};
const TEXT: Record<Tone, string> = {
  up: 'text-[var(--green-ink)]',
  bad: 'text-[var(--red)]',
  idle: 'text-[var(--amber)]',
};

function ServiceRow({
  svc,
  disabled,
  onRestart,
}: {
  svc: ServiceView;
  disabled: boolean;
  onRestart: (name: string) => void;
}) {
  const t = tone(svc.state);
  return (
    <div className="flex items-center gap-3 px-4 py-2.5">
      <span className={cn('badge-dot', DOT[t])} aria-hidden />
      <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-secondary-foreground">
        {svc.name}
      </span>
      <span className={cn('font-mono text-xs', TEXT[t])}>{svc.state}</span>
      {svc.restarts > 0 ? (
        <span className="font-mono text-[11px] text-muted-foreground">↻{svc.restarts}</span>
      ) : null}
      <Button
        variant="outline"
        size="icon-sm"
        title={`Restart ${svc.name}`}
        disabled={disabled}
        onClick={() => onRestart(svc.name)}
      >
        <Icons.refresh />
      </Button>
    </div>
  );
}

export function ServicesPanel({
  id,
  running,
  box,
}: {
  id: string;
  running: boolean;
  /** Its `access`, when the hub says what the viewer may do. */
  box?: Pick<Box, 'access' | 'owner'>;
}) {
  const [data, setData] = useState<ServicesResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const roleDenied = useDenied('manageBoxes');
  const denied = box ? controlDenied(box, 'manage', roleDenied) : roleDenied;

  const load = useCallback(async () => {
    try {
      setData((await hubRpc.boxes.services.list({ params: { id } })) as ServicesResult);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [id]);

  // Poll while the box is running (services change state); one-shot otherwise.
  useEffect(() => {
    void load();
    if (!running) return;
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
  }, [load, running]);

  const restart = (name?: string) => {
    startTransition(async () => {
      try {
        await hubRpc.boxes.services.restart({ params: { id }, body: name ? { name } : {} });
      } catch (e) {
        window.alert(`Restart failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      await load();
    });
  };

  const services = data?.services ?? [];
  const hasServices = services.length > 0;

  return (
    <>
      <SectionLabel
        right={
          hasServices && denied ? (
            <span className="text-[12px] normal-case tracking-normal text-muted-foreground">
              {roleDenied ? `${roleDenied} to restart` : denied}
            </span>
          ) : hasServices ? (
            <Button
              variant="outline"
              size="sm"
              disabled={!running || pending}
              onClick={() => restart(undefined)}
            >
              <Icons.refresh />
              Restart all
            </Button>
          ) : null
        }
      >
        Services
      </SectionLabel>
      <Card className="divide-y divide-border/60 overflow-hidden">
        {!data && !error ? (
          <div className="px-4 py-3 text-sm text-muted-foreground">Loading…</div>
        ) : error ? (
          <div className="px-4 py-3 text-sm text-muted-foreground">
            Could not load services ({error}).
          </div>
        ) : !hasServices ? (
          <div className="px-4 py-3 text-sm text-muted-foreground">
            {data?.source === 'unavailable'
              ? 'No service status (box not running or no snapshot yet).'
              : 'No services declared in agentbox.yaml.'}
          </div>
        ) : (
          <>
            {data?.source === 'persisted' ? (
              <div className="bg-muted/30 px-4 py-1.5 font-mono text-[11px] text-muted-foreground">
                persisted snapshot — box not running
              </div>
            ) : null}
            {services.map((svc) => (
              <ServiceRow
                key={svc.name}
                svc={svc}
                disabled={!running || pending || Boolean(denied)}
                onRestart={(n) => restart(n)}
              />
            ))}
          </>
        )}
      </Card>
    </>
  );
}
