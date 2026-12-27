import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Film, clock } from '../film';
import { ofPhoto, visible, type Item } from '../model';
import type { Session } from '../session';

const record = (id: string, mimeType: string, metadata = {}) => ofPhoto({ id, fileId: `f-${id}`, fileName: id, mimeType, createdAt: '2024-05-02T00:00:00Z', metadata });
const pair = { motionPhoto: { subtype: 'live_photo_apple', contentIdentifier: 'P' } };

describe('a film', () => {
  let sent: { uri: string; payload: Record<string, unknown>; answer: (a: object) => void; cancelled: boolean }[], asked: string[], film: Film, video: HTMLVideoElement;
  const session = {
    direct: async (id: string) => { asked.push(id); return { url: `u/${id}`, token: 't1', key: new Uint8Array([1, 2]) }; },
    newToken: async () => 't2',
  } as unknown as Session;
  let holds = 0;
  const library = { hold: () => { holds++; return () => { holds--; }; } };
  const start = async (item: Item) => { film = new Film(session, library, item); await film.start(video); };
  beforeEach(() => {
    sent = []; asked = [];
    video = document.createElement('video');
    video.play = async () => {}; video.pause = () => {}; video.load = () => {};
    vi.spyOn(console, 'info').mockImplementation(() => {});
    window.PalmServiceBridge = class {
      onservicecallback = (_: string) => {};
      private mine!: (typeof sent)[0];
      call(uri: string, payload: string) { this.mine = { uri, payload: JSON.parse(payload), answer: (a) => this.onservicecallback(JSON.stringify(a)), cancelled: false }; sent.push(this.mine); }
      cancel() { this.mine.cancelled = true; }
    };
  });
  afterEach(() => { film.release(); delete window.PalmServiceBridge; vi.restoreAllMocks(); });

  it('downloads, plays, ends, and lets go of the player', async () => {
    holds = 0;
    await start(record('v', 'video/mp4'));
    expect([asked, holds]).toEqual([['f-v'], 1]);
    expect(sent[0].payload).toEqual({ subscribe: true, url: 'u/f-v', token: 't1', key: btoa('\x01\x02'), inside: false });
    sent[0].answer({ progress: 0.5 });
    expect(film.state.downloaded).toBe(0.5);
    sent[0].answer({ ready: 'http://127.0.0.1:1/x' });
    expect([film.state.downloaded, video.src]).toEqual([null, 'http://127.0.0.1:1/x']);
    video.onplaying!(new Event('playing'));
    expect(film.state).toMatchObject({ showing: true, playing: true, waiting: false });
    video.onended!(new Event('ended'));
    expect(film.state.ended).toBe(true);
    film.release();
    expect([sent[0].cancelled, video.hasAttribute('src'), holds]).toEqual([true, false, 0]);
  });

  it('gives the service a new token when it asks', async () => {
    await start(record('v', 'video/mp4'));
    sent[0].answer({ unauthorized: true });
    await vi.waitFor(() => expect(sent[1]?.payload).toEqual({ token: 't2' }));
  });

  it('plays a Live Photo’s clip, or what is inside a Motion Photo', async () => {
    await start(record('s', 'image/heic', { device: { liveVideoFileID: 'f-clip' } }));
    await start(record('g', 'image/jpeg', { motionPhoto: { subtype: 'motion_photo_google' } }));
    expect(asked).toEqual(['f-clip', 'f-g']);
    expect(sent.map((s) => s.payload.inside)).toEqual([false, true]);
  });

  it('says what went wrong, with the service’s reason over the player’s', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await start(record('v', 'video/mp4'));
    video.onerror!(new Event('error'));
    sent[0].answer({ failed: 'network' });
    vi.advanceTimersByTime(1000);
    expect(film.state.failure).toMatch(/connection/);
    await start(record('v', 'video/mp4'));
    video.onerror!(new Event('error'));
    vi.advanceTimersByTime(1000);
    expect(film.state.failure).toMatch(/can’t play this kind/);
    film.release();
    await start(record('v', 'video/mp4'));
    sent.at(-1)!.answer({ ready: 'http://127.0.0.1:1/x' });
    vi.advanceTimersByTime(31_000);
    expect(film.state.failure).toMatch(/too long/);
    vi.useRealTimers();
  });

  it('starts nothing once it was left', async () => {
    film = new Film(session, library, record('v', 'video/mp4'));
    const starting = film.start(video);
    film.release();
    await starting;
    expect(sent).toEqual([]);
  });
});

it('tells a still which clip is its own before hiding it', () => {
  const [still, ...more] = visible([record('s', 'image/heic', pair), record('c', 'video/quicktime', pair)]);
  expect([still.id, still.clip, still.moves, more.length]).toEqual(['s', 'f-c', true, 0]);
  expect(visible([still])).toEqual([still]);
});

it('writes the time', () => { expect([0, 65.9, 3725, NaN].map(clock)).toEqual(['0:00', '1:05', '1:02:05', '0:00']); });
