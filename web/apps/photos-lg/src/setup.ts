import { closeTvPairing, createTvPairing, initSodium, openTvPairingReply, type TvPairingAttempt, type TvPairingPackage } from '@neutrino/e2e-crypto';
import { call, subscribe, type Subscription } from './bus';
import { CLIENT_ID, Session, SetupError, type Saved } from './session';
import { NoSecureStorage, type Vault } from './vault';

const SERVICE = 'com.neutrino.photos.lg.service';
/** Under the 5 minutes the server gives an authorization code, so a stale code is never on screen. */
export const CODE_MILLIS = 4 * 60 * 1000;

export type SetupState =
  | { step: 'starting' } | { step: 'no-network' } | { step: 'signing-in' }
  /** `code` is the JSON the QR code carries. */
  | { step: 'showing'; code: string }
  | { step: 'confirm'; session: Session }
  | { step: 'failed'; message: string }
  /** This TV can never be set up, so there is nothing to try again. */
  | { step: 'unsupported'; message: string }
  | { step: 'done'; session: Session };

/** The code on screen, the reply, and the wait for OK. It listens only while the code is showing. */
export class Setup {
  state: SetupState = { step: 'starting' };
  onChange: () => void = () => {};
  private listening: Subscription | null = null;
  private attempt: TvPairingAttempt | null = null;
  private renew: ReturnType<typeof setTimeout> | undefined;
  /** Goes up whenever what is on screen is replaced; late answers to an older one are dropped. */
  private round = 0;

  constructor(private readonly vault: Vault<Saved>, private readonly tvName: string) {}

  private set(state: SetupState): void { this.state = state; this.onChange(); }

  /** Starts, or restarts after a failure. Leaves an exchange already under way alone. */
  async show(): Promise<void> {
    if (['signing-in', 'confirm', 'done', 'unsupported'].includes(this.state.step)) return;
    this.hide();
    const round = this.round;
    this.set({ step: 'starting' });
    try {
      await initSodium();
      await this.vault.prepare();
    } catch (e) {
      if (round === this.round) this.set({ step: e instanceof NoSecureStorage ? 'unsupported' : 'failed', message: message(e) });
      return;
    }
    if (round !== this.round) return;
    this.listening = subscribe(`${SERVICE}/listen`, { subscribe: true }, (answer) => {
      if (round !== this.round) return;
      const reply = answer.reply as { id: number; body: string } | undefined;
      if (reply) void this.receive(reply, round);
      else void this.offer(answer.port as number, answer.addresses as string[], round);
    }, (e) => { if (round === this.round) { this.hide(); this.set({ step: 'failed', message: message(e) }); } });
  }

  private async offer(port: number, addresses: string[], round: number): Promise<void> {
    clearTimeout(this.renew);
    if (this.attempt) closeTvPairing(this.attempt);
    this.attempt = null;
    if (!addresses.length) return this.set({ step: 'no-network' });
    const attempt = await createTvPairing(CLIENT_ID, addresses.map((a) => `${a}:${port}`), this.tvName);
    if (round !== this.round || this.attempt) return closeTvPairing(attempt);
    this.attempt = attempt;
    this.renew = setTimeout(() => void this.offer(port, addresses, round), CODE_MILLIS);
    this.set({ step: 'showing', code: JSON.stringify(attempt.offer) });
  }

  private async receive(reply: { id: number; body: string }, round: number): Promise<void> {
    let pkg: TvPairingPackage | null = null;
    try { if (this.attempt) pkg = openTvPairingReply(reply.body, this.attempt); } catch { /* answered below */ }
    const { won } = await call(`${SERVICE}/answer`, { id: reply.id, accepted: pkg !== null }).catch(() => ({ won: false }));
    // `won` is false for a second good reply, or one whose sender has already given up.
    if (!pkg || !won || round !== this.round) return;
    this.hide();
    const mine = this.round;
    this.set({ step: 'signing-in' });
    try {
      const session = await Session.signIn(pkg, `${this.tvName} - Neutrino Photos`);
      if (mine === this.round) this.set({ step: 'confirm', session }); else await session.leave();
    } catch (e) {
      if (mine === this.round) this.set({ step: 'failed', message: message(e) });
    }
  }

  async confirm(): Promise<void> {
    if (this.state.step !== 'confirm') return;
    const { session } = this.state;
    this.set({ step: 'signing-in' });
    try {
      await session.save(this.vault);
    } catch (e) {
      await session.leave();
      return this.set({ step: 'failed', message: message(e) });
    }
    // A TV that could not reach the key file is still set up: every launch tries again.
    await session.addOlderKeys().catch(() => {});
    this.set({ step: 'done', session });
  }

  async cancel(): Promise<void> {
    if (this.state.step !== 'confirm') return;
    const { session } = this.state;
    this.set({ step: 'signing-in' });
    await session.leave();
    this.set({ step: 'starting' });
    await this.show();
  }

  hide(): void {
    this.round++;
    clearTimeout(this.renew);
    this.listening?.cancel();
    this.listening = null;
    if (this.attempt) closeTvPairing(this.attempt);
    this.attempt = null;
  }
}

const message = (e: unknown) => (e instanceof SetupError || e instanceof NoSecureStorage ? e.message : 'Something went wrong. Try again.');
