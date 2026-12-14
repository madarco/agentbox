'use client';

import { useEffect, useState, type ReactNode } from 'react';

/**
 * The App / CLI switch of a guide that covers both. `<ViaSwitch />` is the
 * control; `<ViaApp>` and `<ViaCli>` wrap the text and pictures of each path.
 * `<ViaSwitch web />` adds a Web UI choice, for `<ViaWeb>` blocks.
 * The choice is kept in localStorage and set on <html data-via>, so every
 * block on the page (and the next page) follows it; CSS does the hiding
 * (app/docs/pixel.css), with the app shown until a choice is read. A page
 * whose switch has no Web UI shows the app for a saved Web UI choice.
 */
const KEY = 'agb-via';
type Via = 'app' | 'cli' | 'web';

function read(raw: string | null | undefined, web: boolean): Via {
  if (raw === 'cli') return 'cli';
  if (raw === 'web' && web) return 'web';
  return 'app';
}

function apply(via: Via) {
  document.documentElement.dataset.via = via;
}

export function ViaSwitch({ web = false }: { web?: boolean }) {
  const [via, setVia] = useState<Via>('app');

  useEffect(() => {
    const saved = read(localStorage.getItem(KEY), web);
    setVia(saved);
    apply(saved);
    // Another switch on the page, or another tab, changed it.
    const sync = () => setVia(read(document.documentElement.dataset.via, web));
    window.addEventListener('agb-via', sync);
    return () => window.removeEventListener('agb-via', sync);
  }, [web]);

  function pick(next: Via) {
    localStorage.setItem(KEY, next);
    apply(next);
    setVia(next);
    window.dispatchEvent(new Event('agb-via'));
  }

  return (
    <div className="agb-via-switch" role="group" aria-label="Show the steps for">
      <span>Show the steps for</span>
      <button type="button" aria-pressed={via === 'app'} onClick={() => pick('app')}>
        Menu-bar app
      </button>
      <button type="button" aria-pressed={via === 'cli'} onClick={() => pick('cli')}>
        CLI
      </button>
      {web ? (
        <button type="button" aria-pressed={via === 'web'} onClick={() => pick('web')}>
          Web UI
        </button>
      ) : null}
    </div>
  );
}

export function ViaApp({ children }: { children: ReactNode }) {
  return <div className="agb-via agb-via-app">{children}</div>;
}

export function ViaCli({ children }: { children: ReactNode }) {
  return <div className="agb-via agb-via-cli">{children}</div>;
}

export function ViaWeb({ children }: { children: ReactNode }) {
  return <div className="agb-via agb-via-web">{children}</div>;
}
