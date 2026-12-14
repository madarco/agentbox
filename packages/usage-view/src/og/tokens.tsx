import type { ReactElement } from 'react';

// Home-page theme tokens (public/home.html :root) so OG images match the site.
export const OG = {
  paper: '#f6f6f3',
  panel: '#ffffff',
  ink: '#16181c',
  muted: '#7b818b',
  faint: '#a4a9b0',
  line: '#e3e3dd',
  accent: '#128a4f',
  accentSoft: '#eaf4ee',
  term: '#0e1218',
  termText: '#c8ccd3',
  termFaint: '#7c828c',
} as const;

// IBM Plex (the site's typefaces) as raw TTF for satori — Google Fonts serves
// woff2, which satori can't parse; the IBM/plex repo ships complete TTFs.
const PLEX = 'https://cdn.jsdelivr.net/gh/IBM/plex@v6.4.0';
const FONT_URLS = {
  sans400: `${PLEX}/IBM-Plex-Sans/fonts/complete/ttf/IBMPlexSans-Regular.ttf`,
  sans600: `${PLEX}/IBM-Plex-Sans/fonts/complete/ttf/IBMPlexSans-SemiBold.ttf`,
  mono400: `${PLEX}/IBM-Plex-Mono/fonts/complete/ttf/IBMPlexMono-Regular.ttf`,
  mono600: `${PLEX}/IBM-Plex-Mono/fonts/complete/ttf/IBMPlexMono-SemiBold.ttf`,
} as const;

export interface OgFont {
  name: string;
  data: ArrayBuffer;
  weight: 400 | 600;
  style: 'normal';
}

async function fetchFont(url: string): Promise<ArrayBuffer | null> {
  try {
    // A hanging CDN must not stall every render that shares this promise.
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    return await res.arrayBuffer();
  } catch {
    return null;
  }
}

// Fetch once per server process; satori tolerates missing fonts (falls back to
// a built-in sans) so a flaky CDN degrades gracefully rather than failing build.
type FontFace = readonly [name: string, weight: 400 | 600, url: string];
function fontLoader(faces: readonly FontFace[]): () => Promise<OgFont[]> {
  let cached: Promise<OgFont[]> | null = null;
  return () => {
    cached ??= (async () => {
      const data = await Promise.all(faces.map(([, , url]) => fetchFont(url)));
      const fonts = faces.flatMap(([name, weight], i): OgFont[] =>
        data[i] ? [{ name, data: data[i], weight, style: 'normal' }] : [],
      );
      // A partial set is not kept: the next render fetches again.
      if (fonts.length < faces.length) cached = null;
      return fonts;
    })();
    return cached;
  };
}

/** IBM Plex, for the docs, bench and share images. */
export const loadShareFonts = fontLoader([
  ['IBM Plex Sans', 400, FONT_URLS.sans400],
  ['IBM Plex Sans', 600, FONT_URLS.sans600],
  ['IBM Plex Mono', 400, FONT_URLS.mono400],
  ['IBM Plex Mono', 600, FONT_URLS.mono600],
]);

export function boxMark(color: string, size = 60): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 385 382" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M325 16H59C35.804 16 17 34.804 17 58V324C17 347.196 35.804 366 59 366H325C348.196 366 367 347.196 367 324V58C367 34.804 348.196 16 325 16Z"
        fill="none"
        stroke={color}
        strokeWidth="31"
      />
      <path d="M255 191H129V317H255V191Z" stroke={color} strokeWidth="10" />
      <path d="M236 210H148V298H236V210Z" fill={color} />
    </svg>
  );
}
