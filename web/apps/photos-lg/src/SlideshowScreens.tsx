import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import type { Library } from './library';
import { dateOf, type Album, type Item } from './model';
import type { Pictures } from './pictures';
import { SessionEnded } from './session';
import { SECONDS, SlideOrder, Slideshow, type Options, type Slide } from './slideshow';
import { isPointing, useKeys } from './ui';

const RETRY_MILLIS = 15_000, FADE_SECONDS = 1.2;

interface Choice { id: string; label: string; value?: string; chosen?: boolean; pick: () => void }

/** What to play on the left, how on the right. Every choice is kept as it is made. */
export function SlideshowSetup({ options, albums, active, onChange, onStart, onBack }: { options: Options; albums: Album[]; active: boolean; onChange: (o: Options) => void; onStart: () => void; onBack: () => void }) {
  const set = (change: Partial<Options>) => onChange({ ...options, ...change }), { source } = options, onOff = (on: boolean) => (on ? 'On' : 'Off');
  const photos: Choice[] = [
    { id: 'everything', label: 'Everything', chosen: source.is === 'everything', pick: () => set({ source: { is: 'everything' } }) },
    { id: 'favorites', label: 'Favorites', chosen: source.is === 'favorites', pick: () => set({ source: { is: 'favorites' } }) },
    ...albums.map((a) => ({ id: `album ${a.id}`, label: a.title, value: a.count.toLocaleString(), chosen: source.is === 'album' && source.id === a.id, pick: () => set({ source: { is: 'album', id: a.id, title: a.title } }) })),
  ];
  const how: Choice[] = [
    { id: 'start', label: 'Start', chosen: true, pick: onStart },
    { id: 'seconds', label: 'Each photo', value: `${options.seconds} seconds`, pick: () => set({ seconds: SECONDS[(SECONDS.indexOf(options.seconds) + 1) % SECONDS.length] }) },
    { id: 'shuffle', label: 'Shuffle', value: onOff(options.shuffle), pick: () => set({ shuffle: !options.shuffle }) },
    { id: 'motion', label: 'Slow zoom', value: onOff(options.motion), pick: () => set({ motion: !options.motion }) },
    { id: 'dates', label: 'Show dates', value: onOff(options.dates), pick: () => set({ dates: !options.dates }) },
  ];
  const columns = [photos, how], [focus, setFocus] = useState({ column: 1, id: 'start' }), list = useRef<HTMLDivElement>(null);
  const items = columns[focus.column], at = Math.max(0, items.findIndex((c) => c.id === focus.id));
  useEffect(() => { if (!isPointing()) list.current?.querySelector('.focused')?.scrollIntoView({ block: 'nearest' }); }, [focus]);
  useKeys(active, (key) => {
    if (key === 'back') return onBack();
    if (key === 'play') return onStart();
    if (key === 'ok') return items[at].pick();
    if (key === 'left') return focus.column === 1 ? setFocus({ column: 0, id: (photos.find((c) => c.chosen) ?? photos[0]).id }) : undefined;
    if (key === 'right') return focus.column === 0 ? setFocus({ column: 1, id: 'start' }) : undefined;
    if (key === 'up' || key === 'down') setFocus({ column: focus.column, id: items[Math.max(0, Math.min(items.length - 1, at + (key === 'up' ? -1 : 1)))].id });
  });
  const column = (c: number) => columns[c].map((choice, i) => (
    <div key={choice.id} className={`option${choice.chosen ? ' chosen' : ''}${focus.column === c && i === at ? ' focused' : ''}`}
      onMouseMove={() => { if (isPointing()) setFocus({ column: c, id: choice.id }); }} onClick={() => { setFocus({ column: c, id: choice.id }); choice.pick(); }}>
      <span>{choice.label}</span>{choice.value && <span className="value">{choice.value}</span>}
    </div>
  ));
  return (
    <main className="setup">
      <section><h2>Photos</h2><div className="options" ref={list}>{column(0)}</div></section>
      <section>
        <h2>Slideshow</h2>
        {column(1)}
        <p className="dim">To protect its screen, an LG TV may dim the picture after a while, and starts its own screensaver after about 30 minutes. Reopen Neutrino Photos to go on.</p>
      </section>
    </main>
  );
}

/** The shuffle in use, so that leaving and starting again goes on through it. */
export class Orders {
  private last: { photos: string; shuffle: boolean; order: SlideOrder } | null = null;
  for(photos: Item[], shuffle: boolean): SlideOrder {
    const same = photos.map((p) => p.id).join();
    if (this.last?.photos !== same || this.last.shuffle !== shuffle) this.last = { photos: same, shuffle, order: new SlideOrder(photos.length, shuffle) };
    return this.last.order;
  }
}

/** Finds the photos and plays them until it is left. Left and right step, OK pauses. */
export function SlideshowScreen({ library, pictures, orders, options, active, onBack }: { library: Library; pictures: Pictures; orders: Orders; options: Options; active: boolean; onBack: () => void }) {
  const [photos, setPhotos] = useState<Item[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      // An album that can't be read is waited for. Playing everything instead could put on the room's
      // screen just what the album was chosen to leave out.
      try {
        const found = await library.slides(options.source);
        if (!live) return;
        if (found?.length) return setPhotos(found);
        setNote(found && 'There are no photos here yet.');
      } catch (e) {
        if (!live || e instanceof SessionEnded) return;
        setNote('This album can’t be loaded right now.');
      }
      timer = setTimeout(() => void look(), RETRY_MILLIS);
    };
    void look();
    return () => { live = false; clearTimeout(timer); };
  }, [library, options.source]);
  useKeys(active && !photos, (key) => { if (key === 'back') onBack(); });
  if (photos) return <Player photos={photos} pictures={pictures} orders={orders} options={options} active={active} onBack={onBack} />;
  return <main className="viewer waiting">{note ? <p>{note}</p> : <div className="spinner" />}</main>;
}

function Player({ photos, pictures, orders, options, active, onBack }: { photos: Item[]; pictures: Pictures; orders: Orders; options: Options; active: boolean; onBack: () => void }) {
  const [show] = useState(() => new Slideshow(pictures, photos, orders.for(photos, options.shuffle), options.seconds));
  const { slide, before, stuck, paused, coming } = useSyncExternalStore(show.subscribe, () => show.state);
  useEffect(() => {
    // Behind another app or the TV's screensaver it waits, and then goes on from the same photo.
    const look = () => { if (document.hidden) show.stop(); else show.start(); };
    look();
    document.addEventListener('visibilitychange', look);
    return () => { document.removeEventListener('visibilitychange', look); show.stop(); pictures.expect([]); };
  }, [show, pictures]);
  useKeys(active, (key) => {
    if (key === 'back') onBack();
    else if (key === 'left') show.press('back');
    else if (key === 'right') show.press('next');
    else if (key === 'ok') show.pause(!paused);
    else if (key === 'play' || key === 'pause') show.pause(key === 'pause');
  });
  if (!slide) return <main className="viewer waiting">{stuck ? <p>These photos can’t be opened right now.</p> : <div className="spinner" />}</main>;
  return (
    <main className={paused ? 'viewer paused' : 'viewer'} onClick={() => show.pause(!paused)}>
      {before && <Page key={before.number} slide={before} options={options} />}
      <Page key={slide.number} slide={slide} options={options} />
      {coming ? <div className="spinner corner" /> : paused && <p className="pausedNote">Paused</p>}
    </main>
  );
}

function Page({ slide, options }: { slide: Slide; options: Options }) {
  // In on one, out on the next, drifting a different way each time.
  const style = options.motion ? { animationDuration: `${options.seconds + 2 * FADE_SECONDS}s`, animationDirection: slide.number % 2 ? 'reverse' : 'normal', '--drift': slide.number % 4 < 2 ? '2%' : '-2%' } as CSSProperties : undefined;
  return (
    <div className="slide">
      {/* The photo is never cropped to the screen; its own cover, dimmed, fills what it leaves. */}
      {slide.cover && <img className="backdrop" src={slide.cover} alt="" />}
      <img className={options.motion ? 'full moving' : 'full'} style={style} src={slide.url} alt="" />
      {options.dates && <p className="when">{new Date(dateOf(slide.item)).toLocaleDateString(undefined, { dateStyle: 'long' })}</p>}
    </div>
  );
}
