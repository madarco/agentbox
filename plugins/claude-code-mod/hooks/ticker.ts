import type { EventKind, EventLine } from '../types';

export const ICON_SVG =
  '<svg width="385" height="382" viewBox="0 0 385 382" fill="none" xmlns="http://www.w3.org/2000/svg">' +
  '<path d="M325 16H59C35.804 16 17 34.804 17 58V324C17 347.196 35.804 366 59 366H325C348.196 366 367 347.196 367 324V58C367 34.804 348.196 16 325 16Z" fill="#F6F6F3" stroke="#161A20" stroke-width="31"/>' +
  '<path d="M255 191H129V317H255V191Z" stroke="#161A20" stroke-width="10"/>' +
  '<path d="M236 210H148V298H236V210Z" fill="#161A20"/>' +
  '</svg>';

/** Mid-tones that read on both the light and the dark desktop theme. */
export const KIND_HEX: Record<EventKind, string> = {
  push: '#3b82f6',
  pr: '#22a06b',
  merged: '#8b5cf6',
  closed: '#9ca3af',
  ready: '#22a06b',
  failed: '#e5484d',
  box: '#9ca3af',
};

export const TICKER_WIDTH = 340;
export const TICKER_HEIGHT = 16;
const LINE = TICKER_HEIGHT;
const SLIDE_S = 0.45;
const HOLD_S = 2.6;
const MOVE_S = 0.35;
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif";

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Keyframes that slide the first line in from the right, then roll up one line
 * per HOLD_S and stop on the last. Percentages of one run, so the whole roll is
 * one CSS animation with `forwards` fill and no script.
 */
function keyframes(n: number): { css: string; seconds: number } {
  const total = SLIDE_S + (n - 1) * HOLD_S;
  const pct = (t: number) => `${((t / total) * 100).toFixed(2)}%`;
  const frames = [
    `0% { transform: translate(28px, 0px); opacity: 0 }`,
    `${pct(SLIDE_S)} { transform: translate(0px, 0px); opacity: 1 }`,
  ];
  for (let i = 1; i < n; i++) {
    const end = SLIDE_S + i * HOLD_S;
    frames.push(
      `${pct(end - MOVE_S)} { transform: translate(0px, -${(i - 1) * LINE}px); opacity: 1 }`,
    );
    frames.push(`${pct(end)} { transform: translate(0px, -${i * LINE}px); opacity: 1 }`);
  }
  return { css: `@keyframes roll { ${frames.join(' ')} }`, seconds: total };
}

/**
 * The right-hand ticker: one line per event, right-aligned, a colored dot
 * before each. `lines` runs oldest to newest; the roll ends on the newest.
 */
export function tickerSvg(lines: readonly EventLine[], animate: boolean): string {
  const shown = animate ? lines : lines.slice(-1);
  const rows = shown
    .map(
      (l, i) =>
        `<text x="${TICKER_WIDTH - 2}" y="${i * LINE + 12}" text-anchor="end">` +
        `<tspan fill="${KIND_HEX[l.kind]}">●</tspan><tspan dx="5">${esc(l.text)}</tspan></text>`,
    )
    .join('');
  const anim = animate ? keyframes(shown.length) : null;
  const style =
    `text { font: 12px ${FONT}; fill: #8b8f98 }` +
    (anim
      ? ` ${anim.css} .roll { animation: roll ${anim.seconds.toFixed(2)}s ease-out forwards;` +
        ` transform: translate(0px, -${(shown.length - 1) * LINE}px) }`
      : '');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${TICKER_WIDTH}" height="${LINE}" ` +
    `viewBox="0 0 ${TICKER_WIDTH} ${LINE}"><style>${style}</style><g class="roll">${rows}</g></svg>`
  );
}
