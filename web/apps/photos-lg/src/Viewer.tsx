import { useEffect, useState } from 'react';
import { Cover, Icon } from './Cover';
import { dateOf, isPhoto, isVideo, type Item } from './model';
import { Passed, explain, type Pictures } from './pictures';
import { SessionEnded } from './session';
import { useKeys } from './ui';

/** Long enough that holding an arrow doesn't fetch every photo on the way past. */
const PASSING_MILLIS = 150;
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
 */
export function Viewer({ pictures, photos, start, active, onBack }: { pictures: Pictures; photos: Item[]; start: number; active: boolean; onBack: (index: number) => void }) {
  const [index, setIndex] = useState(start);
  const [forward, setForward] = useState(true);
  const [caption, setCaption] = useState(false);
  const [ready, setReady] = useState<string | null>(null);
  const item = photos[index];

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

  const move = (by: 1 | -1) => { setForward(by > 0); setIndex((i) => Math.max(0, Math.min(photos.length - 1, i + by))); };
  useKeys(active, (key) => {
    if (key === 'back') onBack(index);
    else if (key === 'left') move(-1);
    else if (key === 'right') move(1);
    else if (key === 'up') setCaption(true);
    else if (key === 'down') setCaption(false);
    else if (key === 'ok') setCaption((c) => !c);
  });

  return (
    <main className="viewer" onClick={(e) => { if (e.clientX < 480) move(-1); else if (e.clientX > 1440) move(1); else setCaption((c) => !c); }}>
      <Page key={item.id} pictures={pictures} item={item} onReady={() => setReady(item.id)} />
      {isVideo(item) && <div className="unplayable"><Icon name="play" /><p>Videos don’t play on this TV yet</p></div>}
      {caption && (
        <footer>
          <p>{new Date(dateOf(item)).toLocaleString(undefined, DATE)}</p>
          <p className="dim">{item.name.replace(/\.[^.]+$/, '') || item.name}  ·  {(index + 1).toLocaleString()} of {photos.length.toLocaleString()}</p>
        </footer>
      )}
    </main>
  );
}
