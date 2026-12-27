import { memo, useEffect, useRef, useState } from 'react';
import { isVideo, type Item } from './model';
import type { Pictures } from './pictures';

/** Held down, rows go by faster than they can be fetched: only what stays is asked for. */
const PASSING_MILLIS = 80;

// Near the screen counts, so covers are there before they scroll in.
const near = new Map<Element, () => void>();
const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) near.get(e.target)?.();
}, { scrollMargin: '360px' } as IntersectionObserverInit);

/** An item's cover, or a mark while it has none. */
export const Cover = memo(function Cover({ pictures, item, whole }: { pictures: Pictures; item: Item; whole?: boolean }) {
  const [url, setUrl] = useState(() => pictures.cover(item));
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = box.current;
    if (url || !element || !item.cover) return;
    let timer: ReturnType<typeof setTimeout> | undefined, stop: (() => void) | undefined;
    const ask = () => { near.delete(element); observer?.unobserve(element); timer = setTimeout(() => { stop = pictures.wantCover(item, setUrl); }, PASSING_MILLIS); };
    if (observer) { near.set(element, ask); observer.observe(element); } else ask();
    return () => { near.delete(element); observer?.unobserve(element); clearTimeout(timer); stop?.(); };
  }, [pictures, item, url]);
  return (
    <div ref={box} className={whole ? 'cover whole' : 'cover'}>
      {url ? <img src={url} alt="" decoding="async" /> : <Icon name={isVideo(item) ? 'play' : 'picture'} />}
    </div>
  );
});

const PATHS = {
  play: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm-2 14.5v-9l6 4.5-6 4.5Z',
  pause: 'M7 5h4v14H7V5Zm6 0h4v14h-4V5Z',
  picture: 'M19 5v14H5V5h14m0-2H5a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2Zm-4.9 8.9-3 3.9L9 13.1 6 17h12l-3.9-5.1Z',
  star: 'M12 17.3 18.2 21l-1.7-7L22 9.2l-7.2-.6L12 2 9.2 8.6 2 9.2 7.5 14l-1.7 7Z',
  moves: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm0-3a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm0 12a5 5 0 1 1 0-10 5 5 0 0 1 0 10Zm0-16a11 11 0 1 0 0 22 11 11 0 0 0 0-22Zm0 20a9 9 0 1 1 0-18 9 9 0 0 1 0 18Z',
};
export const Icon = ({ name, className }: { name: keyof typeof PATHS; className?: string }) => <svg className={className ?? 'icon'} viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[name]} fill="currentColor" fillRule="evenodd" /></svg>;

/** What sort of thing it is, and whether it is a favorite, over its cover. */
export function Badges({ item }: { item: Item }) {
  return (
    <>
      {(isVideo(item) || item.moves) && <Icon name={isVideo(item) ? 'play' : 'moves'} className="badge kind" />}
      {item.starred && <Icon name="star" className="badge star" />}
    </>
  );
}
