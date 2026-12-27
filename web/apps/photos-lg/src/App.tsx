import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import QRCode from 'react-qr-code';
import { leaveApp } from './bus';
import { newestPhoto } from './photos';
import { Session, SessionEnded, type Saved } from './session';
import { Setup } from './setup';
import type { Vault } from './vault';

declare const __VERSION__: string;

/** LG's remote sends Back as 461; Escape stands in for it on a computer. */
const isBack = (e: KeyboardEvent) => e.keyCode === 461 || e.key === 'Escape';

/** Arrows move between a screen's buttons, and Back does what the screen says. */
function useRemote(onBack: () => void): void {
  const back = useRef(onBack);
  back.current = onBack;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isBack(e)) { e.preventDefault(); back.current(); return; }
      const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')], at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[at < 0 ? 0 : Math.max(0, Math.min(buttons.length - 1, at + step))]?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

/** The pointer and the arrows share one highlight. */
function Button({ first, onClick, children }: { first?: boolean; onClick: () => void; children: ReactNode }) {
  return <button autoFocus={first} onMouseEnter={(e) => e.currentTarget.focus()} onClick={onClick}>{children}</button>;
}

function Message({ title, detail, busy, children }: { title: string; detail?: string; busy?: boolean; children?: ReactNode }) {
  return (
    <main className="message">
      {busy && <div className="spinner" />}
      <h1>{title}</h1>
      {detail && <p>{detail}</p>}
      {children && <div className="buttons" key={title}>{children}</div>}
    </main>
  );
}

function SetupScreen({ vault, tvName, onDone }: { vault: Vault<Saved>; tvName: string; onDone: (s: Session) => void }) {
  const [setup] = useState(() => new Setup(vault, tvName));
  const state = useSyncExternalStore(useCallback((changed) => { setup.onChange = changed; return () => { setup.onChange = () => {}; }; }, [setup]), () => setup.state);
  useEffect(() => {
    const onVisible = () => { if (document.hidden) setup.hide(); else void setup.show(); };
    onVisible();
    document.addEventListener('visibilitychange', onVisible);
    return () => { document.removeEventListener('visibilitychange', onVisible); setup.hide(); };
  }, [setup]);
  useEffect(() => { if (state.step === 'done') onDone(state.session); }, [state, onDone]);
  useRemote(() => { if (state.step === 'confirm') void setup.cancel(); else if (state.step !== 'signing-in') leaveApp(); });

  switch (state.step) {
    case 'showing':
      return (
        <main className="code">
          <div>
            <h1>Set up with your iPhone</h1>
            <ol>
              <li>Connect your phone to the same Wi-Fi as this TV.</li>
              <li>Open Neutrino Photos, then Settings › Add a TV.</li>
              <li>Scan this code.</li>
            </ol>
            <p className="dim">Your encryption key goes straight from your phone to this TV. It never passes through our servers.</p>
          </div>
          <div className="qr"><QRCode value={state.code} size={600} /></div>
        </main>
      );
    case 'starting': return <Message title="Getting ready…" busy />;
    case 'no-network': return <Message title="Connect this TV to your network" detail="Setup needs this TV and your phone on the same network." />;
    case 'confirm':
      return (
        <Message title="Is this your account?" detail={state.session.email}>
          <Button first onClick={() => void setup.confirm()}>Yes, finish setup</Button>
          <Button onClick={() => void setup.cancel()}>No, cancel</Button>
        </Message>
      );
    case 'failed': return <Message title="This TV wasn’t set up" detail={state.message}><Button first onClick={() => void setup.show()}>Try again</Button></Message>;
    case 'unsupported': return <Message title="This TV can’t be set up" detail={state.message} />;
    default: return <Message title="Setting up…" busy />;
  }
}

type Shown = { url: string; name: string; date: string | null } | 'loading' | 'none' | 'failed';

function PhotoScreen({ session, onRemoved }: { session: Session; onRemoved: () => void }) {
  const [photo, setPhoto] = useState<Shown>('loading');
  const [asking, setAsking] = useState<'no' | 'yes' | 'removing'>('no');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true, url: string | undefined;
    setPhoto('loading');
    newestPhoto(session).then((p) => {
      if (!live) return;
      setPhoto(p ? { url: url = URL.createObjectURL(p.blob), name: p.name, date: p.date } : 'none');
    }, (e) => { if (live && !(e instanceof SessionEnded)) { console.error('photo', e); setPhoto('failed'); } });
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [session, attempt]);
  useRemote(() => { if (asking === 'yes') setAsking('no'); else if (asking === 'no') leaveApp(); });

  if (asking === 'removing') return <Message title="Removing…" busy />;
  if (asking === 'yes') {
    return (
      <Message title="Remove this TV?" detail="It will be signed out, and your key erased from it. To use it again you’ll need to scan its code.">
        <Button first onClick={() => setAsking('no')}>Keep</Button>
        <Button onClick={() => { setAsking('removing'); void session.leave().finally(onRemoved); }}>Remove</Button>
      </Message>
    );
  }
  const loaded = typeof photo === 'object';
  return (
    <main className="photo">
      {loaded && <img src={photo.url} alt="" onError={() => setPhoto('failed')} />}
      {photo === 'loading' && <Message title="Opening your newest photo…" busy />}
      {photo === 'none' && <Message title="No photos to show yet" />}
      {photo === 'failed' && <Message title="Couldn’t open a photo" detail="Check this TV’s internet connection, then try again." />}
      <footer>
        <span>{loaded ? [photo.name, photo.date?.slice(0, 10)].filter(Boolean).join(' • ') : session.email}</span>
        <span className="dim">Neutrino Photos {__VERSION__}</span>
        {photo === 'failed' && <Button first onClick={() => setAttempt((n) => n + 1)}>Try again</Button>}
        <Button first={photo !== 'failed'} onClick={() => setAsking('yes')}>Remove this TV</Button>
      </footer>
    </main>
  );
}

function Unreadable({ onRetry, onReset }: { onRetry: () => void; onReset: () => void }) {
  useRemote(leaveApp);
  return (
    <Message title="Couldn’t open this TV’s saved account" detail="Try again, or set the TV up from the start.">
      <Button first onClick={onRetry}>Try again</Button>
      <Button onClick={onReset}>Set up again</Button>
    </Message>
  );
}

export function App({ vault, tvName }: { vault: Vault<Saved>; tvName: string }) {
  const [session, setSession] = useState<Session | null | 'loading' | 'unreadable'>('loading');
  const adopt = useCallback((s: Session) => { s.onEnded = () => setSession(null); setSession(s); }, []);
  const restore = useCallback(async () => {
    setSession('loading');
    try {
      const saved = await Session.restore(vault);
      if (!saved) { setSession(null); return; }
      adopt(saved);
      saved.addOlderKeys().catch(() => {});
    } catch (e) {
      console.error('restore', e);
      setSession('unreadable');
    }
  }, [vault, adopt]);
  useEffect(() => { void restore(); }, [restore]);

  if (session === 'loading') return <Message title="Getting ready…" busy />;
  if (session === 'unreadable') return <Unreadable onRetry={() => void restore()} onReset={() => void vault.erase().then(() => setSession(null))} />;
  if (!session) return <SetupScreen vault={vault} tvName={tvName} onDone={adopt} />;
  return <PhotoScreen session={session} onRemoved={() => setSession(null)} />;
}
