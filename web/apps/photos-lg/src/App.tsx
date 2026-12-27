import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { leaveApp } from './bus';
import { Disk } from './disk';
import { Grid, type Reveal } from './Grid';
import { Home } from './Home';
import { Library } from './library';
import { FAVORITES, timeline as byMonth, type Album, type Item, type Timeline } from './model';
import { Pictures } from './pictures';
import { HttpError, Session, SessionEnded, type Saved } from './session';
import { SetupScreen, Unreadable } from './SetupScreens';
import { DEFAULTS, readOptions, type Options } from './slideshow';
import { Orders, SlideshowScreen, SlideshowSetup } from './SlideshowScreens';
import { Button, Message, useRemote } from './ui';
import type { Vault } from './vault';
import { Viewer } from './Viewer';
import { Workers } from './work';

declare const __VERSION__: string;

function Settings({ session, active, onRemove, onBack }: { session: Session; active: boolean; onRemove: () => void; onBack: () => void }) {
  const [asking, setAsking] = useState(false);
  useRemote(() => { if (asking) setAsking(false); else onBack(); }, active);
  if (asking) {
    return (
      <Message title="Remove this TV?" detail="It will be signed out, and your key and photos erased from it. To use it again you’ll need to scan its code.">
        <Button first onClick={() => setAsking(false)}>Keep</Button>
        <Button onClick={onRemove}>Remove</Button>
      </Message>
    );
  }
  return (
    <Message title="Settings" detail={`Signed in as ${session.email}. Neutrino Photos ${__VERSION__}.`}>
      <Button first onClick={onBack}>Done</Button>
      <Button onClick={() => setAsking(true)}>Remove this TV</Button>
    </Message>
  );
}

/** A screen with nothing to show but words, which Back leaves. */
function Notice({ active, onBack, ...message }: { active: boolean; onBack: () => void; title: string; detail?: string; busy?: boolean; children?: ReactNode }) {
  useRemote(onBack, active);
  return <Message {...message} />;
}

/** An album, fetched when it is opened. */
function AlbumScreen({ library, album, active, onBack, children }: { library: Library; album: Album; active: boolean; onBack: () => void; children: (t: Timeline) => ReactNode }) {
  const [photos, setPhotos] = useState<Timeline | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setFailure(null);
    library.album(album.id).then((t) => { if (live) setPhotos(t); }, (e) => { if (live && !(e instanceof SessionEnded)) setFailure(e instanceof HttpError ? 'Try again in a moment.' : 'The server can’t be reached. Check this TV’s connection.'); });
    return () => { live = false; };
  }, [library, album, attempt]);
  if (photos?.photos.length) return children(photos);
  if (photos) return <Notice active={active} onBack={onBack} title="Nothing here yet" detail="Press Back to go home." />;
  if (failure) return <Notice active={active} onBack={onBack} title="Couldn’t open this album" detail={failure}><Button first onClick={() => setAttempt((n) => n + 1)}>Try again</Button></Notice>;
  return <Notice active={active} onBack={onBack} title="Opening…" busy />;
}

/** What can be on screen over Home. Each is left by Back, to the one under it. */
type Screen =
  | { is: 'all' } | { is: 'favorites' } | { is: 'album'; album: Album } | { is: 'settings' } | { is: 'slideshow' } | { is: 'playing' }
  /** The photos as they were when one was opened, so a refresh doesn't move them under the viewer. */
  | { is: 'viewer'; photos: Item[]; start: number };

/** Screens underneath stay as they were left, out of sight and out of reach. */
const Layer = ({ active, children }: { active: boolean; children: ReactNode }) => <div className={active ? 'layer' : 'layer under'} {...(active ? {} : { inert: '' })}>{children}</div>;

function Photos({ session, disk, onRemove }: { session: Session; disk: Disk; onRemove: () => void }) {
  const [work] = useState(() => new Workers());
  const [library] = useState(() => new Library(session, disk, work));
  const [pictures] = useState(() => new Pictures(session, library, disk, work));
  const state = useSyncExternalStore(library.subscribe, () => library.state);
  const [stack, setStack] = useState<Screen[]>([]);
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const [options, setOptions] = useState(DEFAULTS);
  useEffect(() => { void disk.get('slideshow').then((kept) => { if (kept) setOptions(readOptions(kept)); }); }, [disk]);
  const choose = (o: Options) => { setOptions(o); void disk.set('slideshow', o); };
  /** Left and started again, the slideshow goes on through the same shuffle. */
  const [orders] = useState(() => new Orders());
  useEffect(() => {
    const look = () => { if (!document.hidden) void library.refresh(); };
    look();
    document.addEventListener('visibilitychange', look);
    return () => { document.removeEventListener('visibilitychange', look); pictures.clear(); };
  }, [library, pictures]);

  const open = (screen: Screen) => setStack((s) => [...s, screen]);
  const back = useCallback(() => setStack((s) => s.slice(0, -1)), []);
  const { timeline } = state, notice = state.offline ? 'Offline' : null;
  const favorites = useMemo(() => byMonth(timeline?.photos.filter((p) => p.starred) ?? []), [timeline]);

  const grid = (of: Timeline, title: string, active: boolean) => <Grid pictures={pictures} timeline={of} title={title} notice={notice} active={active} reveal={reveal} onOpen={(i) => open({ is: 'viewer', photos: of.photos, start: i })} onBack={back} />;
  const show = (screen: Screen, active: boolean) => {
    switch (screen.is) {
      case 'all': return timeline?.photos.length ? grid(timeline, 'All photos', active) : <Notice active={active} onBack={back} title="No photos yet" />;
      case 'favorites': return favorites.photos.length ? grid(favorites, 'Favorites', active) : <Notice active={active} onBack={back} title="No favorites now" />;
      case 'album': return <AlbumScreen library={library} album={screen.album} active={active} onBack={back}>{(t) => grid(t, screen.album.title, active)}</AlbumScreen>;
      case 'settings': return <Settings session={session} active={active} onRemove={onRemove} onBack={back} />;
      case 'slideshow': return <SlideshowSetup options={options} albums={state.albums} active={active} onChange={choose} onStart={() => open({ is: 'playing' })} onBack={back} />;
      case 'playing': return <SlideshowScreen library={library} pictures={pictures} orders={orders} options={options} active={active} onBack={back} />;
      case 'viewer': return <Viewer session={session} library={library} pictures={pictures} photos={screen.photos} start={screen.start} active={active} onBack={(i) => { setReveal({ id: screen.photos[i].id }); back(); }} />;
    }
  };
  const settings = <Button onClick={() => open({ is: 'settings' })}>Settings</Button>;
  const home = (active: boolean) => {
    if (!timeline && !state.offline && !state.error) return <Notice active={active} onBack={leaveApp} title="Loading your library…" detail="The first time can take a minute." busy />;
    if (!timeline) return <Notice active={active} onBack={leaveApp} title="Couldn’t load your library" detail={state.error ?? 'The server can’t be reached. Check this TV’s connection.'}><Button first onClick={() => void library.refresh(true)}>Try again</Button>{settings}</Notice>;
    if (!timeline.photos.length) return <Notice active={active} onBack={leaveApp} title="No photos yet" detail="Photos you add on your phone or the web will show here.">{settings}</Notice>;
    return (
      <Home library={library} pictures={pictures} state={state} active={active} reveal={reveal} onBack={leaveApp}
        onOpen={(row, i) => open({ is: 'viewer', photos: row.photos, start: i })} onMore={(row) => open({ is: row.key === FAVORITES ? 'favorites' : 'all' })}
        onAlbum={(album) => open({ is: 'album', album })} onAll={() => open({ is: 'all' })} onSlideshow={() => open({ is: 'slideshow' })} onSettings={() => open({ is: 'settings' })} />
    );
  };
  return (
    <>
      <Layer active={!stack.length}>{home(!stack.length)}</Layer>
      {stack.map((screen, i) => <Layer key={i} active={i === stack.length - 1}>{show(screen, i === stack.length - 1)}</Layer>)}
    </>
  );
}

type Account = { session: Session; disk: Disk } | 'loading' | 'unreadable' | 'removing' | null;

export function App({ vault, tvName }: { vault: Vault<Saved>; tvName: string }) {
  const [account, setAccount] = useState<Account>('loading');
  /** Nothing of an account stays once its session is gone, whichever side ended it. */
  const forget = useCallback(async (disk: Disk) => { await disk.erase().catch((e) => console.error('erase', e)); setAccount(null); }, []);
  const adopt = useCallback((session: Session) => {
    const disk = new Disk();
    session.onEnded = () => { void forget(disk); };
    setAccount({ session, disk });
  }, [forget]);
  const restore = useCallback(async () => {
    setAccount('loading');
    try {
      const saved = await Session.restore(vault);
      // Also finishes an erasure that was cut short.
      if (!saved) { await forget(new Disk()); return; }
      adopt(saved);
      saved.addOlderKeys().catch(() => {});
    } catch (e) {
      console.error('restore', e);
      setAccount('unreadable');
    }
  }, [vault, adopt, forget]);
  useEffect(() => { void restore(); }, [restore]);

  if (account === 'loading') return <Message title="Getting ready…" busy />;
  if (account === 'removing') return <Message title="Removing…" busy />;
  if (account === 'unreadable') return <Unreadable onRetry={() => void restore()} onReset={() => void vault.erase().then(() => forget(new Disk()))} />;
  if (!account) return <SetupScreen vault={vault} tvName={tvName} onDone={adopt} />;
  const { session, disk } = account;
  return <Photos session={session} disk={disk} onRemove={() => { setAccount('removing'); void session.leave().finally(() => forget(disk)); }} />;
}
