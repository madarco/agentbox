import type { CSSProperties, ReactNode } from 'react';

// Figure with an optional screenshot. With no `src` it renders a dashed
// placeholder + caption — drop a real image in later by adding `src`.
// `width` (CSS px, half the 2x capture's pixel width) shows a small crop at
// its own size, centered on a gradient, instead of stretching it to the column.
export function Figure({
  src,
  alt,
  caption,
  width,
}: {
  src?: string;
  alt?: string;
  caption?: ReactNode;
  width?: number;
}) {
  return (
    <figure className="agb-figure">
      {src ? (
        // The frame draws the stepped border around the image.
        <span className={width ? 'agb-figure-frame agb-figure-stage' : 'agb-figure-frame'}>
          <img
            src={src}
            alt={alt ?? ''}
            style={width ? ({ '--agb-fig-w': `${width}px` } as CSSProperties) : undefined}
          />
        </span>
      ) : (
        <div className="agb-figure-ph" aria-hidden>
          <span>screenshot placeholder</span>
        </div>
      )}
      {caption ? <figcaption>{caption}</figcaption> : null}
    </figure>
  );
}
