'use client';

import { useEffect, useRef } from 'react';

const CELL = 12;
const LEVEL = [0, 0.05, 0.09, 0.14, 0.2, 0.28];
// The ink, then the tints, as theme tokens (app/docs/pixel.css), so the field
// follows light and dark like the sprites do.
const TOKENS = [
  '--agb-px-ink',
  '--agb-px-green',
  '--agb-px-blue',
  '--agb-px-violet',
  '--agb-px-amber',
];

function rnd(i: number, j: number, s: number): number {
  const n = Math.sin(i * 127.1 + j * 311.7 + s * 74.7) * 43758.5453;
  return n - Math.floor(n);
}

/**
 * The shimmering pixels behind a docs page title (the home page's field, on a
 * small canvas). It animates only while on screen, the tab is visible and the
 * reader allows motion; otherwise it holds one still frame.
 */
export function HeroField() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cv = ref.current;
    const ctx = cv?.getContext('2d');
    if (!cv || !ctx) return;

    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let w = 0;
    let h = 0;
    let dpr = 1;
    let colors = ['#16181c', '#128a4f', '#2f6ad0', '#6250d6', '#e0a526'];
    let seen = false;
    let raf = 0;
    let last = 0;
    let t = 2.4;

    const readColors = () => {
      const cs = getComputedStyle(cv);
      colors = TOKENS.map((t, i) => cs.getPropertyValue(t).trim() || colors[i]!);
    };

    const draw = () => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, w, h);
      for (let j = 0; j * CELL < h; j++) {
        for (let i = 0; i * CELL < w; i++) {
          const h1 = rnd(i, j, 1);
          const h2 = rnd(i, j, 2);
          const x = i * CELL;
          const y = j * CELL;
          const wave =
            (Math.sin(i * 0.31 + t * 0.55) +
              Math.sin(j * 0.27 - t * 0.42) +
              Math.sin((i + j) * 0.17 + t * 0.8) +
              Math.sin((i - j) * 0.11 - t * 0.25) +
              4) /
            8;
          const u = (((x * 0.82 + y * 0.57 - t * 190) % 1100) + 1100) % 1100;
          const band = Math.max(0, 1 - Math.abs(u - 550) / 170);
          const tw = Math.pow(Math.max(0, Math.sin(t * (0.8 + h1 * 1.9) + h1 * 50)), 10);
          const lv = Math.min(
            5,
            Math.floor((wave * wave * 0.62 + band * (0.25 + h2 * 0.5) + tw * 0.85) * 6.2),
          );
          if (lv < 1) continue;
          const hue =
            lv < 2 ? 0 : h2 > 0.985 ? 4 : h2 > 0.97 ? 3 : h2 > 0.955 ? 2 : h2 > 0.8 ? 1 : 0;
          ctx.fillStyle = colors[hue]!;
          ctx.globalAlpha = hue ? LEVEL[lv]! * 2.4 : LEVEL[lv]!;
          ctx.fillRect(x, y, CELL - 1, CELL - 1);
        }
      }
    };

    const size = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      w = cv.clientWidth;
      h = cv.clientHeight;
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      draw();
    };

    const loop = (ms: number) => {
      if (ms - last > 48) {
        last = ms;
        t = ms / 1000;
        draw();
      }
      raf = requestAnimationFrame(loop);
    };

    const update = () => {
      const run = seen && !document.hidden && !motion.matches;
      if (run && !raf) raf = requestAnimationFrame(loop);
      if (!run && raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    readColors();
    size();

    const resize = new ResizeObserver(size);
    resize.observe(cv);
    const io = new IntersectionObserver((es) => {
      seen = es.some((e) => e.isIntersecting);
      update();
    });
    io.observe(cv);
    // next-themes flips the `dark` class on <html>.
    const theme = new MutationObserver(() => {
      readColors();
      draw();
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('visibilitychange', update);
    motion.addEventListener('change', update);

    return () => {
      cancelAnimationFrame(raf);
      resize.disconnect();
      io.disconnect();
      theme.disconnect();
      document.removeEventListener('visibilitychange', update);
      motion.removeEventListener('change', update);
    };
  }, []);

  return <canvas ref={ref} className="agb-hero-fx" aria-hidden="true" />;
}
