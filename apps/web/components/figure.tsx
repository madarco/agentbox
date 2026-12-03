import type { ReactNode } from 'react';

// Figure with an optional screenshot. With no `src` it renders a dashed
// placeholder + caption — drop a real image in later by adding `src`.
export function Figure({ src, alt, caption }: { src?: string; alt?: string; caption?: ReactNode }) {
  return (
    <figure className="agb-figure">
      {src ? (
        // The frame draws the stepped border around the image.
        <span className="agb-figure-frame">
          <img src={src} alt={alt ?? ''} />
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
