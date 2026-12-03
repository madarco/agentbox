import type { CSSProperties } from 'react';
import { SPRITES, spriteRuns, type SpriteName } from './sprites';

/** Inline style that may also set the sprite's CSS variables (`--u`, `--c`, `--led`, `--i`, `--x`, `--y`). */
export type PixelStyle = CSSProperties & { [key: `--${string}`]: string | number | undefined };

/**
 * One sprite as a crisp svg, sized by `--u` (CSS px per sprite pixel, from the
 * stylesheet or `style`). Always decorative: what it shows is said in text.
 */
export function Px({
  name,
  className,
  style,
}: {
  name: SpriteName;
  className?: string;
  style?: PixelStyle;
}) {
  const rows = SPRITES[name];
  const w = rows[0].length;
  const h = rows.length;
  const size: PixelStyle = { '--w': w, '--h': h, ...style };
  return (
    <svg
      viewBox={`0 0 ${String(w)} ${String(h)}`}
      shapeRendering="crispEdges"
      className={className ? `agb-px ${className}` : 'agb-px'}
      style={size}
      aria-hidden="true"
      focusable="false"
    >
      {spriteRuns(rows).map((r, i) => (
        <rect key={i} className={'p-' + r.code} x={r.x} y={r.y} width={r.width} height={1} />
      ))}
    </svg>
  );
}

/** The page head's scene: the bot on a box, with sparks around it. */
export function DocScene() {
  return (
    <div className="agb-dscene" aria-hidden="true">
      <Px name="box" style={{ '--x': 7, '--y': 16 }} />
      <Px name="bot" style={{ '--x': 6, '--y': 1 }} />
      <Px name="spark" className="tw" style={{ '--x': 0, '--y': 9, '--i': 1 }} />
      <Px name="plus" className="tw" style={{ '--x': 22, '--y': 4, '--i': 2 }} />
      <Px name="plus" className="tw" style={{ '--x': 21, '--y': 20, '--i': 3 }} />
    </div>
  );
}

/** Foot of every docs page: where boxes run, on a ground line. */
export function DocFoot() {
  return (
    <footer className="agb-doc-foot">
      <div className="parade" aria-hidden="true">
        <Px name="laptop" />
        <Px name="box" />
        <Px name="bot" className="hop" />
        <Px name="server" />
        <Px name="box" style={{ '--c': 'var(--agb-px-blue)', '--led': 'var(--agb-px-amber)' }} />
        <Px name="bot" className="hop" style={{ '--c': 'var(--agb-px-blue)', '--i': 3 }} />
        <Px name="cloud" className="float" />
        <Px name="box" style={{ '--c': 'var(--agb-px-violet)', '--led': 'var(--agb-px-violet)' }} />
      </div>
      <p>
        Built by Marco D&apos;Alia, MIT licensed
        <span>
          <a href="https://github.com/madarco/agentbox" target="_blank" rel="noopener">
            github
          </a>
          <a href="https://www.npmjs.com/package/@madarco/agentbox" target="_blank" rel="noopener">
            npm
          </a>
        </span>
      </p>
    </footer>
  );
}
