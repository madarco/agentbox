// Pixel-art sprites for the hub's pixel layer (components/pixel.tsx). One
// character per pixel; the colours live in app/pixel.css so sprites follow the
// theme:
//   k ink · w card · c owner colour · d owner colour, darker · g brand green
//   a amber · v violet · l line grey · m mid grey · L status light · E eye (blinks)
//   . transparent

export const PIXEL_CODES = ['k', 'w', 'c', 'd', 'g', 'a', 'v', 'l', 'm', 'L', 'E'] as const;
export type PixelCode = (typeof PIXEL_CODES)[number];

// A blinking eye or a status light is drawn over a steady pixel, so the sprite
// keeps its outline while the top one fades.
export const UNDER: Partial<Record<PixelCode, PixelCode>> = { L: 'w', E: 'c' };

export const SPRITES = {
  // five heads, so two people's doubles look a little different
  head0: [
    '....kk....',
    '....kk....',
    '.kkkkkkkk.',
    'kcccccccck',
    'kcEccccEck',
    'kcEccccEck',
    'kcccccccck',
    'kcckkkkcck',
    'kcccccccck',
    '.kkkkkkkk.',
  ],
  head1: [
    '.k......k.',
    '..k....k..',
    '.kkkkkkkk.',
    'kcccccccck',
    'kcEEccEEck',
    'kcccccccck',
    'kcccccccck',
    'kcckkkkcck',
    'kcccccccck',
    '.kkkkkkkk.',
  ],
  head2: [
    '...kkkk...',
    '...kLLk...',
    '.kkkkkkkk.',
    'kcccccccck',
    'kcEEccEEck',
    'kcEEccEEck',
    'kcccccccck',
    'kckkkkkkck',
    'kcccccccck',
    '.kkkkkkkk.',
  ],
  head3: [
    '....k.....',
    '....k.....',
    '.kkkkkkkk.',
    'kcccccccck',
    'kkkkkkkkkk',
    'kwEwwwwEwk',
    'kkkkkkkkkk',
    'kcccccccck',
    'kcckkkkcck',
    '.kkkkkkkk.',
  ],
  head4: [
    '..k....k..',
    '..k....k..',
    '.kkkkkkkk.',
    'kcccccccck',
    'kcEccccEck',
    'kcccccccck',
    'kckcccckck',
    'kcckkkkcck',
    'kcccccccck',
    '.kkkkkkkk.',
  ],
  bot: [
    '......LL......',
    '......kk......',
    '...kkkkkkkk...',
    '..kcccccccck..',
    '..kcEEccEEck..',
    '..kcEEccEEck..',
    '..kcccccccck..',
    '..kcckkkkcck..',
    '...kkkkkkkk...',
    '..kkkkkkkkkk..',
    '.kkddddddddkk.',
    '.kkddccccddkk.',
    '.cckkkkkkkkcc.',
    '...kk....kk...',
    '..kkk....kkk..',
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
  mini: ['kkkkk', 'kwwwk', 'kwLwk', 'kwwwk', 'kkkkk'],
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
  // Ported with the rest; the Triggers page that uses it waits for multi-user.
  bolt: [
    '....kkkk',
    '...kaak.',
    '..kaak..',
    '.kaakkkk',
    'kaaaaaak',
    'kkkkaak.',
    '..kaak..',
    '.kaak...',
    '.kkk....',
  ],
  shield: [
    '.kkkkkkk.',
    'kgggggggk',
    'kgggggwgk',
    'kggggwggk',
    'kgwgwgggk',
    'kggwggggk',
    '.kgggggk.',
    '..kgggk..',
    '...kkk...',
  ],
  sun: [
    '....k....',
    '.k.....k.',
    '...kkk...',
    '..kaaak..',
    'k.kaaak.k',
    '..kaaak..',
    '...kkk...',
    '.k.....k.',
    '....k....',
  ],
  moon: [
    '..kkkk..',
    '.kaakk..',
    'kaak....',
    'kaak....',
    'kaak....',
    'kaaak..k',
    '.kaaakkk',
    '..kkkkk.',
  ],
} as const satisfies Record<string, readonly string[]>;

export type SpriteName = keyof typeof SPRITES;

export const HEADS = [
  'head0',
  'head1',
  'head2',
  'head3',
  'head4',
] as const satisfies readonly SpriteName[];

/** A run of same-coloured pixels on one row, the unit an svg `<rect>` draws. */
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

/**
 * Which head a login gets. A plain string hash (FNV-1a), so the same login
 * draws the same head on every render, on the server and in every browser.
 */
export function headFor(login: string): (typeof HEADS)[number] {
  let h = 0x811c9dc5;
  for (let i = 0; i < login.length; i++) {
    h ^= login.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return HEADS[(h >>> 0) % HEADS.length]!;
}
