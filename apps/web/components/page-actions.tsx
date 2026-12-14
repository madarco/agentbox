'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * The "Copy page" split button in a docs page's head: copy the page as
 * Markdown, view it, or open it in a chat app with a question about it.
 */
export function PageActions({ markdownUrl, pageUrl }: { markdownUrl: string; pageUrl: string }) {
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (
        e instanceof KeyboardEvent ? e.key === 'Escape' : !root.current?.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  async function copy() {
    const res = await fetch(markdownUrl);
    if (!res.ok) return;
    await navigator.clipboard.writeText(await res.text());
    setCopied(true);
    setOpen(false);
    setTimeout(() => setCopied(false), 1600);
  }

  const markdownAbs = new URL(markdownUrl, pageUrl).href;
  const q = `Read ${markdownAbs}, I want to ask questions about it.`;
  const links = [
    { title: 'View as Markdown', hint: 'View this page as plain text', href: markdownUrl },
    {
      title: 'Open in ChatGPT',
      hint: 'Ask questions about this page',
      href: `https://chatgpt.com/?${new URLSearchParams({ hints: 'search', q })}`,
    },
    {
      title: 'Open in Claude',
      hint: 'Ask questions about this page',
      href: `https://claude.ai/new?${new URLSearchParams({ q })}`,
    },
    {
      title: 'Open in Perplexity',
      hint: 'Ask questions about this page',
      href: `https://www.perplexity.ai/search?${new URLSearchParams({ q })}`,
    },
  ];

  return (
    <div className="agb-actions" ref={root}>
      <button type="button" className="agb-actions-copy" onClick={copy}>
        {copied ? 'Copied' : 'Copy page'}
      </button>
      <button
        type="button"
        className="agb-actions-more"
        aria-label="More page actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M1 3l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </button>
      {open ? (
        <div className="agb-actions-menu" role="menu">
          <button type="button" role="menuitem" onClick={copy}>
            <b>Copy page</b>
            <span>Copy page as Markdown for LLMs</span>
          </button>
          {links.map((l) => (
            <a key={l.title} role="menuitem" href={l.href} target="_blank" rel="noreferrer">
              <b>{l.title}</b>
              <span>{l.hint}</span>
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );
}
