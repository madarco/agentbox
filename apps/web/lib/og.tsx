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
export const loadOgFonts = fontLoader([
  ['IBM Plex Sans', 400, FONT_URLS.sans400],
  ['IBM Plex Sans', 600, FONT_URLS.sans600],
  ['IBM Plex Mono', 400, FONT_URLS.mono400],
  ['IBM Plex Mono', 600, FONT_URLS.mono600],
]);

/** The home page's typefaces, for the home image (woff, which satori parses). */
const FONTSOURCE = 'https://cdn.jsdelivr.net/npm/@fontsource';
export const loadGeistFonts = fontLoader([
  ['Geist', 400, `${FONTSOURCE}/geist-sans@5.2.5/files/geist-sans-latin-400-normal.woff`],
  ['Geist', 600, `${FONTSOURCE}/geist-sans@5.2.5/files/geist-sans-latin-600-normal.woff`],
  [
    'Pixelify Sans',
    400,
    `${FONTSOURCE}/pixelify-sans@5.2.7/files/pixelify-sans-latin-400-normal.woff`,
  ],
]);

// Icons from public/ as data URIs, so satori can inline them. Memoized per process.
const iconCache = new Map<string, Promise<string | null>>();

export function localImage(relPathFromPublic: string): Promise<string | null> {
  if (!iconCache.has(relPathFromPublic)) {
    iconCache.set(
      relPathFromPublic,
      (async () => {
        try {
          const { readFile } = await import('node:fs/promises');
          const { join } = await import('node:path');
          const buf = await readFile(join(process.cwd(), 'public', relPathFromPublic));
          const type = relPathFromPublic.endsWith('.svg') ? 'image/svg+xml' : 'image/png';
          return `data:${type};base64,${buf.toString('base64')}`;
        } catch {
          return null;
        }
      })(),
    );
  }
  return iconCache.get(relPathFromPublic)!;
}

export function iconImg(src: string | null, size = 24): ReactElement {
  if (!src) return <div style={{ display: 'flex', width: size, height: size }} />;
  return <img src={src} width={size} height={size} style={{ objectFit: 'contain' }} />;
}

// The home page's pixel sprites (pixels-v7.js in the design), one character per
// pixel: k ink, w white, c owner colour, d darker owner colour, g green, a amber,
// l light grey, L status light, E eye, 1/2 ink and 3/4 owner colour of the first
// and second wave frame.
const SPRITES = {
  box: [
    '.kkkkkkkkkk.',
    'kwwwwwwwwwwk',
    'kwkkkkkkkkwk',
    'kwkcccccckwk',
    'kwkcEccEckwk',
    'kwkcEccEckwk',
    'kwkcccccckwk',
    'kwkcckkcckwk',
    'kwkkkkkkkkwk',
    'kwllllwwLLwk',
    'kwwwwwwwwwwk',
    '.kkkkkkkkkk.',
  ],
  bot: [
    '......LL......',
    '......kk......',
    '...kkkkkkkk...',
    '..kcccccccck..',
    '..kcEEccEEck..',
    '..kcEEccEEck..',
    '..kcccccccck.4',
    '..kcckkkkcck.2',
    '...kkkkkkkk..2',
    '..kkkkkkkkkk2.',
    '.kkddddddddk1.',
    '.kkddccccddk1.',
    '.cckkkkkkkk33.',
    '...kk....kk...',
    '..kkk....kkk..',
  ],
  spark: ['..g..', '..g..', 'ggwgg', '..g..', '..g..'],
  plus: ['.a.', 'aaa', '.a.'],
} as const;

export function sprite(
  name: keyof typeof SPRITES,
  owner: string = OG.accent,
  led = '#28a745',
): { src: string; w: number; h: number } {
  const rows = SPRITES[name];
  const color: Record<string, string> = {
    k: OG.ink,
    '2': OG.ink,
    w: '#ffffff',
    c: owner,
    '4': owner,
    g: '#128a4f',
    a: '#e0a526',
    l: '#d6d6cf',
    L: led,
    E: OG.ink,
  };
  let rects = '';
  rows.forEach((row, y) =>
    [...row].forEach((ch, x) => {
      const at = `x="${x}" y="${y}" width="1" height="1"`;
      if (ch === 'd') {
        rects += `<rect ${at} fill="${owner}"/><rect ${at} fill="#000" fill-opacity=".26"/>`;
      } else if (color[ch]) rects += `<rect ${at} fill="${color[ch]}"/>`;
    }),
  );
  const w = rows[0].length;
  const h = rows.length;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w * 10}" height="${h * 10}" shape-rendering="crispEdges">${rects}</svg>`;
  return { src: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`, w, h };
}

// The AgentBox box mark (public/logo.svg), tintable to sit on light or dark.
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
