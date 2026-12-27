import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import QRCode from 'react-qr-code';
import { leaveApp } from './bus';
import type { Saved, Session } from './session';
import { Setup } from './setup';
import { Button, Message, useRemote } from './ui';
import type { Vault } from './vault';

export function SetupScreen({ vault, tvName, onDone }: { vault: Vault<Saved>; tvName: string; onDone: (s: Session) => void }) {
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

export function Unreadable({ onRetry, onReset }: { onRetry: () => void; onReset: () => void }) {
  useRemote(leaveApp);
  return (
    <Message title="Couldn’t open this TV’s saved account" detail="Try again, or set the TV up from the start.">
      <Button first onClick={onRetry}>Try again</Button>
      <Button onClick={onReset}>Set up again</Button>
    </Message>
  );
}
