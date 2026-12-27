// The TV app's background service, for what the page cannot do itself: listen on the network for the phone,
// and hand the TV's player a video it decrypts.
import os from 'node:os';
import Service from 'webos-service';
import { PairingListener, isPrivate } from './listener';
import { Playback, type PlayRequest } from './video';

const service = new Service('com.neutrino.photos.lg.service');
/** As many as the phone accepts. */
const MAX_ADDRESSES = 8;
const TICK_MILLIS = 3_000;

const addresses = () => Object.values(os.networkInterfaces()).flatMap((list) => list ?? [])
  // Node 18.0 to 18.3 reported the family as a number.
  .filter((a) => !a.internal && (a.family === 'IPv4' || (a.family as unknown) === 4) && isPrivate(a.address))
  .map((a) => a.address).slice(0, MAX_ADDRESSES);

let current: { token: string; listener: PairingListener; ticker?: ReturnType<typeof setInterval> } | null = null;

function stop(token?: string): void {
  if (!current || (token !== undefined && current.token !== token)) return;
  clearInterval(current.ticker);
  current.listener.close();
  current = null;
}

/**
 * Subscribe to listen: answers `{ port, addresses }`, again whenever the addresses change, then
 * `{ reply: { id, body } }` for each reply. Listening ends when one is accepted or the app stops
 * subscribing, which includes the app closing.
 */
service.register('listen', async (message) => {
  stop();
  const token = message.uniqueToken;
  const listener = new PairingListener((id, body) => message.respond({ returnValue: true, reply: { id, body } }), () => stop(token));
  const mine = { token, listener } as NonNullable<typeof current>;
  current = mine;
  try {
    const port = await listener.listen();
    if (current !== mine) return listener.close();
    let last = addresses();
    message.respond({ returnValue: true, subscribed: true, port, addresses: last });
    mine.ticker = setInterval(() => {
      const now = addresses();
      if (now.join() !== last.join()) message.respond({ returnValue: true, subscribed: true, port, addresses: last = now });
    }, TICK_MILLIS);
  } catch (e) {
    if (current === mine) stop();
    message.respond({ returnValue: false, errorText: String(e) });
  }
}, (message) => stop(message.uniqueToken));

service.register('answer', (message) => {
  const { id, accepted } = message.payload as { id: number; accepted: boolean };
  message.respond({ returnValue: true, won: current?.listener.answer(id, accepted === true) ?? false });
});

let playing: { token: string; playback: Playback } | null = null;

function stopPlaying(token?: string): void {
  if (!playing || (token !== undefined && playing.token !== token)) return;
  playing.playback.close();
  playing = null;
}

/**
 * Subscribe to play one video: answers `{ progress }` while an older one downloads, then `{ ready }` with
 * its address, or `{ failed }`. `{ unauthorized }` asks for a new token through `authorize`. It ends when
 * the app stops subscribing, or plays another.
 */
service.register('play', (message) => {
  stopPlaying();
  const playback = new Playback(message.payload as PlayRequest, (event) => message.respond({ returnValue: true, subscribed: true, ...event }));
  playing = { token: message.uniqueToken, playback };
  void playback.open();
}, (message) => stopPlaying(message.uniqueToken));

service.register('authorize', (message) => {
  playing?.playback.authorize((message.payload as { token: string }).token);
  message.respond({ returnValue: true });
});
