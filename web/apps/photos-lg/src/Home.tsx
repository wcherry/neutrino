import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Badges, Cover } from './Cover';
import type { Reveal } from './Grid';
import type { Library, LibraryState } from './library';
import type { Album, Item, Row } from './model';
import type { Pictures } from './pictures';
import { isPointing, useKeys } from './ui';

const MENU = 'menu', ALBUMS = 'albums', MORE = 'more';
interface Place { line: string; id: string }

function AlbumCover({ library, pictures, album }: { library: Library; pictures: Pictures; album: Album }) {
  const [item, setItem] = useState<Item | null>(null);
  useEffect(() => { let live = true; void library.albumCover(album).then((i) => { if (live) setItem(i); }); return () => { live = false; }; }, [library, album]);
  return item && <Cover key={item.fileId} pictures={pictures} item={item} />;
}

export function Home({ library, pictures, state, active, reveal, onOpen, onMore, onAlbum, onAll, onSlideshow, onSettings, onBack }: {
  library: Library; pictures: Pictures; state: LibraryState; active: boolean; reveal: Reveal | null;
  onOpen: (row: Row, index: number) => void; onMore: (row: Row) => void; onAlbum: (album: Album) => void; onAll: () => void; onSlideshow: () => void; onSettings: () => void; onBack: () => void;
}) {
  const { rows, albums } = state;
  const lines = useMemo(() => [
    { key: MENU, ids: ['all', 'slideshow', 'settings'] },
    ...rows.map((r) => ({ key: r.key, ids: [...r.shown.map((p) => p.id), ...(r.more ? [MORE] : [])] })),
    ...(albums.length ? [{ key: ALBUMS, ids: albums.map((a) => a.id) }] : []),
  ], [rows, albums]);
  const [chosen, setChosen] = useState<Place | null>(null);
  /** Coming back to a row goes to where it was left. */
  const left = useRef(new Map<string, string>());
  const root = useRef<HTMLElement>(null);

  // Only what is still there can keep the focus: a refresh may have removed it.
  const there = chosen && lines.some((l) => l.key === chosen.line && l.ids.includes(chosen.id));
  const at: Place = there ? chosen : { line: rows[0].key, id: rows[0].shown[0].id };

  const scrollTo = (place: Place, behavior: ScrollBehavior) => {
    const line = root.current?.querySelector<HTMLElement>(`[data-line="${place.line}"]`), strip = line?.querySelector<HTMLElement>('.strip');
    const tile = strip && [...strip.children].find((c) => (c as HTMLElement).dataset.id === place.id) as HTMLElement | undefined;
    if (!root.current || !line || !strip || !tile) return;
    strip.scrollTo({ left: tile.offsetLeft - (strip.clientWidth - tile.offsetWidth) / 3, behavior });
    root.current.scrollTo({ top: line.offsetTop - (1080 - line.offsetHeight) / 3, behavior });
  };
  const go = (place: Place, behavior: ScrollBehavior) => { left.current.set(place.line, place.id); setChosen(place); scrollTo(place, behavior); };

  // When the focus had to move because its photo went, show where it is now.
  const focus = `${at.line} ${at.id}`;
  useLayoutEffect(() => { if (chosen && !there) go(at, 'instant'); }, [focus]);  

  const revealed = useRef(reveal);
  useLayoutEffect(() => {
    if (!reveal || revealed.current === reveal) return;
    revealed.current = reveal;
    // Past the end of the row's tiles, the focus stays on the one that was opened.
    if (rows.find((r) => r.key === at.line)?.shown.some((p) => p.id === reveal.id)) go({ line: at.line, id: reveal.id }, 'instant');
  }, [reveal]);

  const open = ({ line, id }: Place) => {
    if (line === MENU) return { all: onAll, slideshow: onSlideshow, settings: onSettings }[id]!();
    if (line === ALBUMS) { const album = albums.find((a) => a.id === id); return album && onAlbum(album); }
    const row = rows.find((r) => r.key === line);
    if (row) id === MORE ? onMore(row) : onOpen(row, row.photos.findIndex((p) => p.id === id));
  };
  useKeys(active, (key, held) => {
    if (key === 'back') return onBack();
    if (key === 'ok') return open(at);
    if (key === 'play') return onSlideshow();
    if (key === 'pause') return;
    const l = lines.findIndex((x) => x.key === at.line), line = lines[l], i = line.ids.indexOf(at.id), behavior = held ? 'instant' : 'smooth';
    if (key === 'left' || key === 'right') {
      const id = line.ids[i + (key === 'left' ? -1 : 1)];
      if (id) go({ line: line.key, id }, behavior);
      return;
    }
    const next = lines[l + (key === 'up' ? -1 : 1)];
    if (!next) return;
    left.current.set(at.line, at.id);
    const was = left.current.get(next.key);
    go({ line: next.key, id: was && next.ids.includes(was) ? was : next.ids[0] }, behavior);
  });

  const tile = (line: string, id: string, className: string, content: ReactNode, below?: ReactNode) => (
    <div key={id} data-id={id} className={`${className}${at.line === line && at.id === id ? ' focused' : ''}`}
      onMouseMove={() => { if (isPointing() && (at.line !== line || at.id !== id)) { left.current.set(line, id); setChosen({ line, id }); } }}
      onClick={() => { left.current.set(line, id); setChosen({ line, id }); open({ line, id }); }}>
      {content}{below}
    </div>
  );
  return (
    <main className="home" ref={root}>
      <section data-line={MENU}><div className="strip menu">
        {tile(MENU, 'all', 'choice', 'All photos')}
        {tile(MENU, 'slideshow', 'choice', 'Slideshow')}
        {tile(MENU, 'settings', 'choice', 'Settings')}
        {state.offline && <span className="dim">Offline</span>}
      </div></section>
      {rows.map((row) => (
        <section key={row.key} data-line={row.key}>
          <h2>{row.title}</h2>
          <div className="strip">
            {row.shown.map((p, i) => tile(row.key, p.id, 'poster', <div className="tile"><Cover pictures={pictures} item={p} /><Badges item={p} /></div>, row.captions && <p>{row.captions[i]}</p>))}
            {row.more && tile(row.key, MORE, 'poster', <div className="tile more">See all</div>)}
          </div>
        </section>
      ))}
      {albums.length > 0 && (
        <section data-line={ALBUMS}>
          <h2>Albums</h2>
          <div className="strip">
            {albums.map((a) => tile(ALBUMS, a.id, 'poster', <div className="tile"><AlbumCover library={library} pictures={pictures} album={a} /></div>, <><p>{a.title}</p><p className="count">{a.count === 1 ? '1 item' : `${a.count.toLocaleString()} items`}</p></>))}
          </div>
        </section>
      )}
    </main>
  );
}
