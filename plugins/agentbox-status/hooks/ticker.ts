import type { EventKind, EventLine } from '../types';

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

/** About how wide a line draws at 12px, its dot included; a little over, so a line near the edge keeps its start. */
function lineWidth(text: string): number {
  return Math.ceil([...text].length * 6.6) + 20;
}

/**
 * The right-hand ticker: one line per event, right-aligned, a colored dot
 * before each. `lines` runs oldest to newest; the roll ends on the newest.
 *
 * A narrow window shrinks the drawing's width and keeps its height. So there is
 * no viewBox: one would scale the text down and leave room for the line above.
 * A line wider than what is left starts at the left edge and loses its end.
 */
export function tickerSvg(lines: readonly EventLine[], animate: boolean): string {
  const shown = animate ? lines : lines.slice(-1);
  const rows = shown
    .map(
      (l, i) =>
        `<text class="l${i}" y="${i * LINE + 12}">` +
        `<tspan fill="${KIND_HEX[l.kind]}">●</tspan><tspan dx="5">${esc(l.text)}</tspan></text>`,
    )
    .join('');
  const fits = shown
    .map(
      (l, i) =>
        ` @media (min-width: ${lineWidth(l.text)}px) ` +
        `{ .l${i} { text-anchor: end; transform: translateX(100%) } }`,
    )
    .join('');
  const anim = animate ? keyframes(shown.length) : null;
  const style =
    `text { font: 12px ${FONT}; fill: #8b8f98; transform-box: view-box }` +
    fits +
    (anim
      ? ` ${anim.css} .roll { animation: roll ${anim.seconds.toFixed(2)}s ease-out forwards;` +
        ` transform: translate(0px, -${(shown.length - 1) * LINE}px) }`
      : '');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="${LINE}">` +
    `<style>${style}</style>` +
    `<svg width="100%" height="${LINE}" overflow="hidden"><g class="roll">${rows}</g></svg></svg>`
  );
}
