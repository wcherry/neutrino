import { subscribe, call, type Subscription } from './bus';
import type { Library } from './library';
import { isVideo, type Item } from './model';
import { HttpError, SessionEnded, type Session } from './session';

const SERVICE = 'com.neutrino.photos.lg.service';
const SKIP_SECONDS = 10, START_MILLIS = 30_000;
const FAILURES: Record<string, string> = {
  network: 'The video stopped arriving. Check this TV’s connection, then try again.',
  damaged: 'This video can’t be opened: it is damaged, or this TV’s key doesn’t fit it.',
  space: 'There isn’t enough free space on this TV to open this video.',
  still: 'This photo has no motion to play.',
};
const UNPLAYABLE = 'This TV can’t play this kind of video.';

export interface FilmState {
  /** The picture is up, so what stood in for it can go. */
  showing: boolean;
  playing: boolean; waiting: boolean; ended: boolean; failure: string | null;
  /** How much of an older video is here: those are fetched whole first. */
  downloaded: number | null;
  /** Counts what the remote did to it, for showing the time a while. */
  touched: number;
}

/**
 * One video, or the clip of one Live Photo, from the press of OK until it ends or is stopped. The
 * background service fetches and opens it, and the TV's player reads it from there.
 */
export class Film {
  state: FilmState = { showing: false, playing: false, waiting: true, ended: false, failure: null, downloaded: null, touched: 0 };
  video: HTMLVideoElement | null = null;
  private readonly watchers = new Set<() => void>();
  private service: Subscription | null = null;
  private released = false;
  private resume = () => {};
  private late: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly session: Pick<Session, 'direct' | 'newToken'>, private readonly library: Pick<Library, 'hold'>, readonly item: Item) {}

  readonly subscribe = (changed: () => void) => { this.watchers.add(changed); return () => { this.watchers.delete(changed); }; };
  private set(change: Partial<FilmState>): void { if (this.released) return; this.state = { ...this.state, ...change }; this.watchers.forEach((w) => w()); }
  private fail(failure: string): void { if (!this.state.failure) this.set({ failure, waiting: false, downloaded: null }); }

  async start(video: HTMLVideoElement): Promise<void> {
    const pressed = Date.now(), { item, session } = this;
    this.video = video;
    this.resume = this.library.hold();
    video.onplaying = () => {
      clearTimeout(this.late);
      if (!this.state.showing) console.info(`video started after ${Date.now() - pressed} ms, ${video.videoWidth}x${video.videoHeight}, ${Math.round(video.duration)} s`);
      this.set({ showing: true, playing: true, waiting: false });
    };
    video.onpause = () => this.set({ playing: false });
    video.onwaiting = () => this.set({ waiting: true });
    video.onseeked = () => { if (this.state.showing) this.set({ waiting: false }); };
    video.onended = () => this.set({ ended: true });
    // The service, when it is the one that failed, says why a moment later.
    video.onerror = () => { console.warn('player', video.error?.code); setTimeout(() => this.fail(UNPLAYABLE), 500); };
    try {
      const { url, token, key } = await session.direct(isVideo(item) ? item.fileId : item.clip ?? item.fileId);
      if (this.released) { key?.fill(0); return; }
      const request = { subscribe: true, url, token, key: key && btoa(String.fromCharCode(...key)), inside: !isVideo(item) && !item.clip };
      key?.fill(0);
      this.service = subscribe(`${SERVICE}/play`, request, (answer) => {
        if (this.released) return;
        if (typeof answer.progress === 'number') this.set({ downloaded: answer.progress });
        else if (typeof answer.failed === 'string') this.fail(FAILURES[answer.failed] ?? UNPLAYABLE);
        else if (answer.unauthorized) void session.newToken().then((t) => call(`${SERVICE}/authorize`, { token: t })).catch((e) => { if (!(e instanceof SessionEnded)) this.fail(FAILURES.network); });
        else if (typeof answer.ready === 'string') {
          this.set({ downloaded: null });
          video.src = answer.ready;
          this.late = setTimeout(() => this.fail('This video is taking too long to start. Press OK to try again.'), START_MILLIS);
          // What it can't play, `onerror` tells.
          video.play().catch((e: Error) => { if (e.name === 'NotAllowedError') this.fail('This TV didn’t let the video start. Press OK to try again.'); });
        }
      }, (e) => { console.error('service', e); this.fail('This video can’t be opened right now.'); });
    } catch (e) {
      if (e instanceof SessionEnded) return;
      console.error('video', e);
      this.fail(e instanceof HttpError ? 'The server couldn’t send this video.' : e instanceof TypeError ? FAILURES.network : FAILURES.damaged);
    }
  }

  private touch(): void { this.set({ touched: this.state.touched + 1 }); }
  toggle(playing = !!this.video?.paused): void {
    if (!this.video || !this.state.showing) return;
    this.touch();
    if (playing) void this.video.play().catch(() => {}); else this.video.pause();
  }
  skip(by: 1 | -1): void {
    const { video } = this;
    if (!video || !this.state.showing) return;
    this.touch();
    video.currentTime = Math.max(0, Math.min(video.duration || 0, video.currentTime + by * SKIP_SECONDS));
  }

  /** Takes the TV's player away from it at once: there is only one. */
  release(): void {
    if (this.released) return;
    this.released = true;
    clearTimeout(this.late);
    this.resume();
    this.service?.cancel();
    const { video } = this;
    if (!video) return;
    video.onplaying = video.onpause = video.onwaiting = video.onseeked = video.onended = video.onerror = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
}

/** 1:05, or 1:02:05. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds || 0)), two = (n: number) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}
