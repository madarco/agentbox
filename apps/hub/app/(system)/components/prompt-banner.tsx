'use client';

import { useEffect, useState } from 'react';
import type { HubPrompts } from '@agentbox/hub-api';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { hubRpc } from '@/lib/orpc-client';

const REPO_URL = 'https://github.com/madarco/agentbox';

// One-time asks under the topbar: the GitHub star, then (a day in, once the star
// is answered) the anonymous benchmark. The hub decides which is due
// (`GET /api/v1/prompts`); either answer settles it for good on that hub.
export function PromptBanner() {
  const [prompts, setPrompts] = useState<HubPrompts | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    hubRpc.system
      .prompts()
      .then((p) => live && setPrompts(p))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  const which = prompts?.star ? 'star' : prompts?.bench ? 'bench' : null;
  if (!which) return null;

  async function answer(yes: boolean) {
    if (!which) return;
    // Opened before the await, or the browser treats it as a popup.
    if (which === 'star' && yes) window.open(REPO_URL, '_blank', 'noopener');
    setBusy(true);
    setError(null);
    try {
      setPrompts(await hubRpc.system.answerPrompt({ prompt: which, answer: yes ? 'yes' : 'no' }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const copy =
    which === 'star'
      ? {
          icon: <Icons.star className="mt-0.5 size-4 flex-none text-[var(--green)]" />,
          title: 'Star AgentBox on GitHub?',
          body: 'Help support this open source project. Thanks!',
          yes: 'Yes, star it',
        }
      : {
          icon: <Icons.gauge className="mt-0.5 size-4 flex-none text-[var(--green)]" />,
          title: 'Share anonymous benchmarks?',
          body: 'Once a day, this hub sends sandbox speed numbers to agent-box.sh/bench: boot times, tokens per second and errors by provider. No names, paths or code.',
          yes: 'Yes, share',
        };

  return (
    <div className="mx-4 mt-4 flex flex-wrap items-start gap-3 rounded-xl border border-[var(--green-line)] bg-[var(--green-soft)] p-4 md:mx-6">
      {copy.icon}
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-semibold">{copy.title}</div>
        <div className="mt-0.5 text-[12.5px] text-muted-foreground">
          {copy.body}
          {which === 'bench' ? (
            <>
              {' '}
              <a
                className="underline underline-offset-2 hover:text-[var(--green-ink)]"
                href="https://agent-box.sh/docs/benchmark"
                target="_blank"
                rel="noreferrer"
              >
                What is sent
              </a>
            </>
          ) : null}
        </div>
        {error ? <div className="mt-1 text-[12px] text-destructive">{error}</div> : null}
      </div>
      <div className="flex flex-none items-center gap-2">
        <Button size="sm" disabled={busy} onClick={() => void answer(true)}>
          {copy.yes}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void answer(false)}>
          No thanks
        </Button>
      </div>
    </div>
  );
}
