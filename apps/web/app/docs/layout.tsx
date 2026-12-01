import './pixel.css';
import { DocsLayout } from 'fumadocs-ui/layouts/notebook';
import localFont from 'next/font/local';
import { FullSearchTrigger } from 'fumadocs-ui/layouts/shared/slots/search-trigger';
import type { ReactNode } from 'react';
import { baseOptions } from '@/lib/layout.shared';
import { source } from '@/lib/source';

// The docs pages use Geist + Geist Mono and Pixelify Sans for labels; the rest
// of the site (/bench, /s) keeps the root layout's IBM Plex. Self-hosted
// (../fonts, from @fontsource, OFL) so a build never fetches Google Fonts.
const geist = localFont({
  src: [
    { path: '../fonts/geist-sans-latin-400-normal.woff2', weight: '400', style: 'normal' },
    { path: '../fonts/geist-sans-latin-500-normal.woff2', weight: '500', style: 'normal' },
    { path: '../fonts/geist-sans-latin-600-normal.woff2', weight: '600', style: 'normal' },
  ],
  display: 'swap',
});
const geistMono = localFont({
  src: [
    { path: '../fonts/geist-mono-latin-400-normal.woff2', weight: '400', style: 'normal' },
    { path: '../fonts/geist-mono-latin-500-normal.woff2', weight: '500', style: 'normal' },
    { path: '../fonts/geist-mono-latin-600-normal.woff2', weight: '600', style: 'normal' },
  ],
  display: 'swap',
  adjustFontFallback: false,
});
const pixelify = localFont({
  src: [
    { path: '../fonts/pixelify-sans-latin-400-normal.woff2', weight: '400', style: 'normal' },
    { path: '../fonts/pixelify-sans-latin-500-normal.woff2', weight: '500', style: 'normal' },
    { path: '../fonts/pixelify-sans-latin-600-normal.woff2', weight: '600', style: 'normal' },
  ],
  display: 'swap',
});

// Swaps the root's font variables while a docs page is mounted. On :root, not a
// wrapper, so the search dialog and other portals get them too; leaving /docs
// unmounts it and the rest of the site is back on IBM Plex. `html:root` outranks
// the root layout's font-variable class on <html>.
const DOCS_FONTS = `html:root{--font-agb-sans:${geist.style.fontFamily};--font-agb-mono:${geistMono.style.fontFamily};--font-agb-pixel:${pixelify.style.fontFamily}}`;

export default function Layout({ children }: { children: ReactNode }) {
  const base = baseOptions();
  return (
    <>
      <style>{DOCS_FONTS}</style>
      <DocsLayout
        {...base}
        // Full-width sticky top navbar (brand left; github + version pill right),
        // sidebar below — matches the AgentBox Docs mockup.
        nav={{ ...base.nav, mode: 'top' }}
        // Search lives at the top of the sidebar (like the mockup), not the navbar.
        // The element needs a `key`: fumadocs' notebook Sidebar renders the banner
        // inside a keyless array (`[children, banner]`), so without one React warns.
        // (An FC banner would avoid the array but can't cross the server/client
        // boundary as a function prop.)
        sidebar={{
          banner: <FullSearchTrigger key="agb-search" className="agb-search" />,
        }}
        tree={source.pageTree}
      >
        {children}
      </DocsLayout>
    </>
  );
}
