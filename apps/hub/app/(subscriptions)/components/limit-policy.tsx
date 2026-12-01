'use client';

// `accounts.onLimit` (hub settings 3c): what the hub does when a running box's
// account reaches its plan limit.
import { useEffect, useState } from 'react';
import { Card } from '@/components/ui/card';
import { DeniedNote, useDenied } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';
import { cn } from '@/lib/utils';

type OnLimit = 'ask' | 'switch';

const CHOICES: Array<{ value: OnLimit; title: string; text: string }> = [
  {
    value: 'ask',
    title: 'Ask me',
    text: 'Raise an approval offering the next account of the same agent. Answer it here, in the tray or in the CLI.',
  },
  {
    value: 'switch',
    title: 'Switch on its own',
    text: 'Move the box to the next account of the same agent that is not at its limit.',
  },
];

export function LimitPolicyCard() {
  const [value, setValue] = useState<OnLimit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const denied = useDenied('manageSubscriptions');

  useEffect(() => {
    let alive = true;
    hubRpc.accounts
      .policy()
      .then((j) => {
        if (alive) setValue(j.onLimit);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const choose = async (next: OnLimit) => {
    if (next === value || saving || denied) return;
    setSaving(true);
    setError(null);
    try {
      setValue((await hubRpc.accounts.setPolicy({ onLimit: next })).onLimit);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="overflow-hidden p-5">
      <div className="text-[14.5px] font-semibold">
        When a box&apos;s subscription hits its limit
      </div>
      <div className="mt-0.5 text-[12.5px] text-muted-foreground">
        A setup token or API key restarts the agent on it; a login is written into the box and
        Claude keeps running. The conversation carries on either way.
      </div>
      <div
        role="radiogroup"
        aria-label="When a subscription hits its limit"
        className="mt-4 grid gap-2.5 sm:grid-cols-2"
      >
        {CHOICES.map((c) => (
          <button
            key={c.value}
            type="button"
            role="radio"
            aria-checked={value === c.value}
            disabled={value === null || saving || Boolean(denied)}
            onClick={() => void choose(c.value)}
            className={cn(
              'flex cursor-pointer flex-col items-start justify-start rounded-lg border p-3.5 text-left transition-colors disabled:cursor-default',
              value === c.value
                ? 'border-primary bg-primary/5'
                : 'border-border hover:bg-secondary/60',
            )}
          >
            <div className="text-[13.5px] font-medium">{c.title}</div>
            <div className="mt-0.5 text-[12.5px] text-muted-foreground">{c.text}</div>
          </button>
        ))}
      </div>
      <DeniedNote permission="manageSubscriptions" className="mt-3" />
      {error ? <div className="mt-3 text-[12.5px] text-destructive">{error}</div> : null}
    </Card>
  );
}
