import { useEffect, useState, useSyncExternalStore } from 'react';
import { Cover, Icon } from './Cover';
import { Film } from './film';
import type { Library } from './library';
import { dateOf, isPhoto, isVideo, type Item } from './model';
import { Passed, explain, type Pictures } from './pictures';
import { SessionEnded, type Session } from './session';
import { Stage, StageNotes } from './Stage';
import { useKeys } from './ui';

/** Long enough that holding an arrow doesn't fetch every photo on the way past. */
const PASSING_MILLIS = 150;
const STILL = { showing: false, ended: false, failure: null };
const DATE: Intl.DateTimeFormatOptions = { dateStyle: 'full', timeStyle: 'short' };

function Page({ pictures, item, onReady }: { pictures: Pictures; item: Item; onReady: () => void }) {
  const [url, setUrl] = useState(() => pictures.photo(item));
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    if (!isPhoto(item) || url) return onReady();
    let live = true;
    const timer = setTimeout(() => {
      pictures.loadPhoto(item).then((u) => { if (live) { setUrl(u); onReady(); } }, (e) => {
        if (live && !(e instanceof SessionEnded || e instanceof Passed)) { console.error('photo', e); setFailure(explain(e)); onReady(); }
      });
    }, PASSING_MILLIS);
    return () => { live = false; clearTimeout(timer); };
  }, []);
  return (
    <>
      {url ? <img className="full" src={url} alt="" /> : <Cover pictures={pictures} item={item} whole />}
      {failure ? <p className="note">{failure}</p> : isPhoto(item) && !url && <div className="spinner corner" />}
    </>
  );
}

/**
 * One photo, full screen. Left and right move, OK or up shows its date, Back returns to where it was
 * opened, at the photo last seen. It opens on the cover, then the preview.
 *
 * OK plays a video or a photo that moves. While a video runs, OK pauses it, left and right skip ten
 * seconds, and Back stops it; left and right leave a moving photo as they would any other.
 */
export function Viewer({ session, library, pictures, photos, start, active, onBack }: { session: Session; library: Library; pictures: Pictures; photos: Item[]; start: number; active: boolean; onBack: (index: number) => void }) {
  const [index, setIndex] = useState(start);
  const [forward, setForward] = useState(true);
  const [caption, setCaption] = useState(false);
  const [ready, setReady] = useState<string | null>(null);
  const [film, setFilm] = useState<Film | null>(null);
  const item = photos[index], video = isVideo(item);
  const { showing, ended, failure } = useSyncExternalStore((changed) => film?.subscribe(changed) ?? (() => {}), () => film?.state ?? STILL);
  useEffect(() => { if (ended) setFilm(null); }, [ended]);

  // The next two the way they are going, and the one behind, once this one is up: they would share the TV's processor.
  useEffect(() => {
    const step = forward ? 1 : -1, ahead = [index + step, index + 2 * step, index - step].map((i) => photos[i]).filter((i) => i && isPhoto(i));
    pictures.expect([item, ...ahead]);
    if (ready !== item.id) return;
    let live = true;
    void (async () => { for (const next of ahead) { if (!live) return; await pictures.loadPhoto(next).catch(() => { /* It will say why if they reach it. */ }); } })();
    return () => { live = false; };
  }, [index, forward, ready, photos, pictures]);
  useEffect(() => () => pictures.expect([]), [pictures]);

  const move = (by: 1 | -1) => { setFilm(null); setForward(by > 0); setIndex((i) => Math.max(0, Math.min(photos.length - 1, i + by))); };
  const play = () => { setCaption(false); setFilm(new Film(session, library, item)); };
  /** A video takes the arrows while it runs. One that failed doesn't. */
  const running = film && video && !failure ? film : null;
  const step = (by: 1 | -1) => (running ? running.skip(by) : move(by));
  const ok = () => {
    if (running) running.toggle();
    else if (film && !failure) setFilm(null);
    else if (video || item.moves) play();
    else setCaption((c) => !c);
  };
  useKeys(active, (key) => {
    if (key === 'back') { if (film) setFilm(null); else onBack(index); }
    else if (key === 'left') step(-1);
    else if (key === 'right') step(1);
    else if (key === 'up') setCaption(true);
    else if (key === 'down') setCaption(false);
    else if (key === 'ok') ok();
    else if (running) running.toggle(key === 'play');
    else if (key === 'play' && (video || item.moves)) play();
  });

  return (
    <main className="viewer" onClick={(e) => { if (e.clientX < 480) step(-1); else if (e.clientX > 1440) step(1); else ok(); }}>
      {film && <Stage film={film} />}
      {!showing && <Page key={item.id} pictures={pictures} item={item} onReady={() => setReady(item.id)} />}
      {!film && video && <div className="playHint"><Icon name="play" /></div>}
      {!film && !video && item.moves && !caption && <div className="liveHint"><Icon name="moves" />{item.clip ? 'Live' : 'Motion'}</div>}
      {film && <StageNotes film={film} timed={video && !caption} />}
      {caption && (
        <footer>
          <p>{new Date(dateOf(item)).toLocaleString(undefined, DATE)}</p>
          <p className="dim">{item.name.replace(/\.[^.]+$/, '') || item.name}  ·  {(index + 1).toLocaleString()} of {photos.length.toLocaleString()}</p>
        </footer>
      )}
    </main>
  );
}
