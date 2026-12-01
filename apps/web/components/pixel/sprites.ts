// Pixel-art sprites for the docs pages, from the AgentBox Docs design
// (pixels-v7.js). One character per pixel; the colours live in
// app/docs/pixel.css, so sprites follow the light and dark themes:
//   k ink · w paper · c owner colour · d owner colour, darker · g green
//   a amber · l light grey · m mid grey · L status light · E eye (blinks)
//   1/2 ink in frame 1/2 · 3/4 owner colour in frame 1/2 · . transparent

export const PIXEL_CODES = [
  'k',
  'w',
  'c',
  'd',
  'g',
  'a',
  'l',
  'm',
  'L',
  'E',
  '1',
  '2',
  '3',
  '4',
] as const;
export type PixelCode = (typeof PIXEL_CODES)[number];

// A blinking eye or a status light is drawn over a steady pixel, so the
// sprite keeps its shape while the top one fades.
export const UNDER: Partial<Record<PixelCode, PixelCode>> = { L: 'w', E: 'c' };

export const SPRITES = {
  mark: [
    '.kkkkkkkk.',
    'k........k',
    'k........k',
    'k........k',
    'k..kkkk..k',
    'k..kkkk..k',
    'k..kkkk..k',
    'k..kkkk..k',
    'k........k',
    '.kkkkkkkk.',
  ],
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
  // The arm on the right waves between frame 1 (down) and frame 2 (up).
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
  head: ['...kk...', '.kkkkkk.', 'kcccccck', 'kcEccEck', 'kcccccck', 'kcckkcck', '.kkkkkk.'],
  key: ['.kkk........', 'kaaakkkkkkkk', 'ka.aaaaaaaak', 'kaaakkkakakk', '.kkk..kkkkk.'],
  laptop: [
    '..kkkkkkkkkkkk..',
    '..kwwwwwwwwwwk..',
    '..kwgwwwwwwwwk..',
    '..kwwgwwwwwwwk..',
    '..kwgwwggwwwwk..',
    '..kwwwwwwwwwwk..',
    '..kkkkkkkkkkkk..',
    'kkkkkkkkkkkkkkkk',
    'kllllllkkllllllk',
    'kkkkkkkkkkkkkkkk',
  ],
  server: [
    'kkkkkkkkkkk',
    'kwllllwwLwk',
    'kwwwwwwwwwk',
    'kkkkkkkkkkk',
    'kwllllwwgwk',
    'kwwwwwwwwwk',
    'kkkkkkkkkkk',
    'kwllllwwawk',
    'kwwwwwwwwwk',
    'kkkkkkkkkkk',
  ],
  cloud: [
    '.....kkkk.......',
    '...kkwwwwkkkk...',
    '..kwwwwwwwwwwk..',
    '.kwwwwwwwwwwwwk.',
    'kwwwwwwwwwwwwwwk',
    'kwwwwwwwwwwwwwwk',
    '.kkkkkkkkkkkkkk.',
  ],
  spark: ['..g..', '..g..', 'ggwgg', '..g..', '..g..'],
  plus: ['.a.', 'aaa', '.a.'],
} as const satisfies Record<string, readonly string[]>;

export type SpriteName = keyof typeof SPRITES;

/** A run of same-coloured pixels on one row: one svg `<rect>`. */
export interface PixelRun {
  x: number;
  y: number;
  width: number;
  code: PixelCode;
}

function isCode(ch: string): ch is PixelCode {
  return (PIXEL_CODES as readonly string[]).includes(ch);
}

/** The sprite as runs: steady under-pixels first, then the visible layer. */
export function spriteRuns(rows: readonly string[]): PixelRun[] {
  const under: PixelRun[] = [];
  const top: PixelRun[] = [];
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; ) {
      const ch = row[x]!;
      if (!isCode(ch)) {
        x++;
        continue;
      }
      let n = 1;
      while (x + n < row.length && row[x + n] === ch) n++;
      const base = UNDER[ch];
      if (base) under.push({ x, y, width: n, code: base });
      top.push({ x, y, width: n, code: ch });
      x += n;
    }
  });
  return under.concat(top);
}
