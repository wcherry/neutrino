'use client';

import React, { createContext, useContext, useEffect, useRef, useState } from 'react';

/** Turns the address of a stored picture into one an `<img>` can load. */
export type ImageLoader = (src: string) => string | Promise<string>;

const Loader = createContext<ImageLoader>((src) => src);

/** Says how the `StoredImage`s below it are loaded: a page's session, or a link guest's. */
export const StoredImageProvider = Loader.Provider;

const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
/** Not an image: makes the `<img>` report its error as it would for any other. */
const BROKEN = 'data:,';

export type StoredImageProps = Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> & { src: string };

/**
 * An `<img>` for a picture that has to be fetched as the signed-in user. Other addresses work too.
 * `loading="lazy"` waits until it is nearly in view.
 */
export function StoredImage({ src, loading, onLoad, ...rest }: StoredImageProps) {
  const load = useContext(Loader);
  const ref = useRef<HTMLImageElement>(null);
  const [near, setNear] = useState(loading !== 'lazy' || typeof IntersectionObserver === 'undefined');
  const [shown, setShown] = useState<{ src: string; url: string } | null>(null);

  useEffect(() => {
    if (near || !ref.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setNear(true);
    }, { rootMargin: '400px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [near]);

  useEffect(() => {
    if (!near) return;
    let current = true;
    const url = load(src);
    if (typeof url === 'string') return setShown({ src, url });
    url.then(
      (u) => current && setShown({ src, url: u }),
      () => current && setShown({ src, url: BROKEN }),
    );
    return () => { current = false; };
  }, [src, near, load]);

  // The first render already has it when there is nothing to load.
  const url = shown?.src === src ? shown.url : null;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- a static export has no image optimiser
    <img ref={ref} {...rest} src={url ?? BLANK} onLoad={url ? onLoad : undefined} />
  );
}
