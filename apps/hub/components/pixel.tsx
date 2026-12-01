'use client';

import Link from 'next/link';
import { useMemo, type CSSProperties } from 'react';
import { useStore } from '@/lib/boxes/store';
import { cn } from '@/lib/utils';
import { headFor, SPRITES, spriteRuns, type SpriteName } from './pixel-sprites';

/** Inline style that may also set the sprite's CSS variables (`--c`, `--led`, `--i`). */
export type PixelStyle = CSSProperties & { [key: `--${string}`]: string | number | undefined };

/**
 * One sprite as a crisp svg. `u` is the size of one pixel in CSS px; `size`
 * fits the sprite's width instead. Decorative unless it has a `title`.
 */
export function Px({
  name,
  u,
  size,
  className,
  style,
  title,
}: {
  name: SpriteName;
  u?: number;
  size?: number;
  className?: string;
  style?: PixelStyle;
  title?: string;
}) {
  const rows = SPRITES[name];
  const runs = useMemo(() => spriteRuns(rows), [rows]);
  const w = rows[0].length;
  const h = rows.length;
  const k = u ?? (size ? size / w : 3);
  return (
    <svg
      viewBox={`0 0 ${String(w)} ${String(h)}`}
      width={w * k}
      height={h * k}
      shapeRendering="crispEdges"
      className={cn('pxl', 'pxl-' + name, className)}
      style={style}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
    >
      {title ? <title>{title}</title> : null}
      {runs.map((r, i) => (
        <rect key={i} className={'pxl-' + r.code} x={r.x} y={r.y} width={r.width} height={1} />
      ))}
    </svg>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const s = parts.length > 1 ? parts[0]![0]! + parts[parts.length - 1]![0]! : name.slice(0, 2);
  return s.toUpperCase() || '?';
}

/**
 * The signed-in user's avatar. From 32px up it is their double, a pixel head
 * picked by their login; smaller it is a notched tile with their initials,
 * since a head that small reads as noise. Decorative: the name sits beside it.
 */
export function PixelAvatar({
  login,
  name,
  size = 24,
  className,
}: {
  login: string;
  name: string;
  size?: number;
  className?: string;
}) {
  if (size < 32) {
    const style: PixelStyle = {
      fontSize: Math.max(9, Math.round(size * 0.4)),
      '--n': size < 22 ? '2px' : '3px',
    };
    return (
      <span className={cn('pxl-av', className)} style={{ width: size, height: size }} aria-hidden>
        <span className="pxl-in" style={style}>
          {initials(name)}
        </span>
      </span>
    );
  }
  const head = headFor(login || name);
  // Whole CSS px per sprite pixel, so the grid stays even; the box centres it.
  const u = Math.max(1, Math.floor(size / SPRITES[head][0].length));
  return (
    <span className={cn('pxl-av', className)} style={{ width: size, height: size }} aria-hidden>
      <Px name={head} u={u} />
    </span>
  );
}

const STRIP_MAX = 8;

function boxesRunning(n: number): string {
  if (n === 0) return 'No boxes running';
  return `${String(n)} ${n === 1 ? 'box' : 'boxes'} running`;
}

/** Header strip: one small lit box per running box. Nothing when none run. */
export function LiveStrip() {
  const { state } = useStore();
  const live = state.boxes.filter((b) => b.status === 'running');
  if (live.length === 0) return null;
  const label = boxesRunning(live.length);
  return (
    <Link href="/" title={label} aria-label={label} className="pxl-strip max-xl:hidden">
      {live.slice(0, STRIP_MAX).map((b, i) => (
        <Px key={b.id} name="mini" u={3} style={{ '--i': i }} />
      ))}
      <span aria-hidden>{live.length} live</span>
    </Link>
  );
}

const FOOT_BOXES = 6;

/**
 * Foot of the main column: the user's double beside the boxes they are
 * running, between their laptop and the server and cloud the boxes live on.
 */
export function PixelFooter() {
  const { state } = useStore();
  const live = state.boxes.filter((b) => b.status === 'running');
  return (
    <footer className="pxl-foot">
      <div className="pxl-parade">
        <Px name="laptop" u={3} />
        <span className="pxl-crew">
          <span className="pxl-hop">
            <Px name="bot" u={3} />
          </span>
          {live.slice(0, FOOT_BOXES).map((b) => {
            const label = b.name || b.task || b.id;
            return (
              <Link key={b.id} href={'/boxes/' + encodeURIComponent(b.id)} title={label}>
                <Px name="box" u={3} title={label} />
              </Link>
            );
          })}
        </span>
        <Px name="server" u={3} />
        <Px name="cloud" u={3} className="pxl-float" />
      </div>
      <div className="pxl-foot-text">
        <b>{boxesRunning(live.length)}</b>
        <span>
          <a href="https://agent-box.sh/docs" target="_blank" rel="noopener">
            docs
          </a>
          <a href="/api/v1/docs" target="_blank" rel="noopener">
            api
          </a>
          <a href="https://github.com/madarco/agentbox" target="_blank" rel="noopener">
            github
          </a>
        </span>
      </div>
    </footer>
  );
}
