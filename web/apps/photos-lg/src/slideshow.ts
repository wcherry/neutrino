// The slideshow without its screen: which photo comes next, when, and what to do when one won't open.
// Ported from the Android TV app's SlideOrder and Player, with their tests.
import type { Item } from './model';

export type Source = { is: 'everything' } | { is: 'favorites' } | { is: 'album'; id: string; title: string };
export interface Options { source: Source; seconds: number; shuffle: boolean; motion: boolean; dates: boolean }
export const SECONDS = [5, 10, 20, 30, 60];
export const DEFAULTS: Options = { source: { is: 'everything' }, seconds: 10, shuffle: true, motion: true, dates: false };

/** What was kept on this TV, with anything unreadable put back to the default. */
export function readOptions(kept: unknown): Options {
  const k = (kept && typeof kept === 'object' ? kept : {}) as Partial<Options>, flag = (v: unknown, or: boolean) => (typeof v === 'boolean' ? v : or);
  const source = k.source?.is === 'favorites' || (k.source?.is === 'album' && k.source.id) ? k.source : DEFAULTS.source;
  return { source, seconds: SECONDS.includes(k.seconds!) ? k.seconds! : DEFAULTS.seconds, shuffle: flag(k.shuffle, DEFAULTS.shuffle), motion: flag(k.motion, DEFAULTS.motion), dates: flag(k.dates, DEFAULTS.dates) };
}

const HISTORY = 200;

/**
 * Which of `size` slides comes next, without end. Shuffled, every slide shows once before any shows
 * again, and a new round never opens on the slide that closed the last. `back` retraces what was shown.
 */
export class SlideOrder {
  private shown: number[] = [];
  private at = -1;
  private round: number[] = [];
  private used = 0;
  constructor(private readonly size: number, private readonly shuffle: boolean, private readonly random: () => number = Math.random) {}

  next(): number {
    if (this.at < this.shown.length - 1) return this.shown[++this.at];
    if (this.used === this.round.length) {
      const last = this.shown.at(-1), round = Array.from({ length: this.size }, (_, i) => i);
      if (this.shuffle) for (let i = round.length - 1; i > 0; i--) { const j = Math.floor(this.random() * (i + 1)); [round[i], round[j]] = [round[j], round[i]]; }
      if (this.size > 1 && round[0] === last) round.push(round.shift()!);
      this.round = round;
      this.used = 0;
    }
    this.shown.push(this.round[this.used++]);
    if (this.shown.length > HISTORY) this.shown.shift(); else this.at++;
    return this.shown[this.at];
  }

  /** The slide before, or the same one at the start of what is remembered. */
  back(): number {
    if (this.at < 0) return this.next();
    if (this.at > 0) this.at--;
    return this.shown[this.at];
  }

  /** The next `count` after the current one, without moving; fewer where a new round would begin. */
  peek(count: number): number[] {
    const ahead = this.shown.slice(this.at + 1, this.at + 1 + count);
    return [...ahead, ...this.round.slice(this.used, this.used + count - ahead.length)];
  }
}

export interface Slide { item: Item; url: string; cover: string | null; number: number }
export interface ShowState { slide: Slide | null; /** Under `slide` while that fades in. */ before: Slide | null; /** Nothing has opened. */ stuck: boolean; paused: boolean; /** A key asked for a photo that isn't here yet. */ coming: boolean }

/** Where photos come from. `Pictures` is one. */
export interface Slides {
  expect(items: Item[]): void;
  loadPhoto(item: Item): Promise<string>;
  loadCover(item: Item): Promise<string | null>;
  /** Which of these can be opened from this TV alone, by place. */
  kept(items: Item[]): Promise<number[]>;
}

/** A HEIC with no preview can take this TV 15 seconds. The photo before it stays up meanwhile. */
const SLIDE_MILLIS = 30_000, COVER_MILLIS = 2_000, RETRY_MILLIS = 15_000, COMING_MILLIS = 400, MANY = 10;

const within = <T>(work: Promise<T>, millis: number): Promise<T | null> => new Promise((resolve) => {
  const late = setTimeout(() => resolve(null), millis);
  work.then(resolve, () => resolve(null)).finally(() => clearTimeout(late));
});

export class Slideshow {
  state: ShowState = { slide: null, before: null, stuck: false, paused: false, coming: false };
  private readonly watchers = new Set<() => void>();
  /** Raised to end the run under way. */
  private run = 0;
  private pressed: 'next' | 'back' | null = null;
  private wake = () => {};

  constructor(private readonly slides: Slides, private readonly photos: Item[], private readonly order: SlideOrder, private readonly seconds: number) {}

  readonly subscribe = (changed: () => void) => { this.watchers.add(changed); return () => { this.watchers.delete(changed); }; };
  private set(change: Partial<ShowState>): void { this.state = { ...this.state, ...change }; this.watchers.forEach((w) => w()); }

  /** Plays, or after `stop` goes on: the photo showing gets its full time again. */
  start(): void { this.stop(); this.asked(false); void this.play(this.run); }
  stop(): void { this.run++; clearTimeout(this.asking); this.wake(); }
  /** Several presses while a photo is on its way count as one. */
  press(key: 'next' | 'back'): void { this.pressed = key; this.wake(); }
  pause(paused: boolean): void {
    if (paused === this.state.paused) return;
    this.set({ paused });
    this.start();
  }

  private asking: ReturnType<typeof setTimeout> | undefined;
  private asked(by: boolean): void {
    clearTimeout(this.asking);
    if (by) this.asking = setTimeout(() => this.set({ coming: true }), COMING_MILLIS);
    else if (this.state.coming) this.set({ coming: false });
  }

  /** Until the time is up or a key is pressed, which it answers. The end of `run` ends it too, and leaves the key for the next. */
  private async wait(run: number, millis: number): Promise<'next' | 'back' | null> {
    if (!this.pressed) {
      await new Promise<void>((resolve) => {
        const timer = millis === Infinity ? undefined : setTimeout(resolve, millis);
        this.wake = () => { clearTimeout(timer); resolve(); };
      });
      if (run !== this.run) return null;
    }
    const key = this.pressed;
    this.pressed = null;
    return key;
  }

  private async play(run: number): Promise<void> {
    const live = () => run === this.run, { photos, order, slides } = this;
    let forward = true, failures = 0, index = this.state.slide ? -1 : order.next();
    const move = () => (forward ? order.next() : order.back());
    while (live()) {
      if (index >= 0) {
        const item = photos[index];
        slides.expect([item, ...order.peek(2).map((i) => photos[i])]);
        const url = await within(slides.loadPhoto(item), SLIDE_MILLIS);
        if (!live()) return;
        if (!url) {
          failures++;
          // Offline with nothing kept, or a key that opens none of it: slow down rather than spin.
          if (failures >= Math.min(MANY, photos.length)) { this.set({ stuck: !this.state.slide }); await this.wait(run, RETRY_MILLIS); }
          // The server is probably gone: go on with what this TV has, trying a new one now and then.
          const kept = failures >= 2 ? await slides.kept(photos) : [];
          index = kept.length ? kept[Math.floor(Math.random() * kept.length)] : move();
          continue;
        }
        // It fills the screen beside the photo; not worth holding the photo back for.
        const cover = await within(slides.loadCover(item), COVER_MILLIS);
        if (!live()) return;
        failures = 0;
        this.asked(false);
        this.set({ stuck: false, before: this.state.slide, slide: { item, url, cover, number: (this.state.slide?.number ?? 0) + 1 } });
      }
      let ahead = true;
      const next = order.peek(2).map((i) => photos[i]);
      if (this.state.slide) slides.expect([this.state.slide.item, ...next]);
      // Skipped when its turn comes, if it can't be opened.
      void (async () => { for (const item of next) { if (!ahead || !live()) return; await slides.loadPhoto(item).catch(() => {}); await slides.loadCover(item).catch(() => {}); } })();
      const key = await this.wait(run, this.state.paused ? Infinity : this.seconds * 1000);
      ahead = false;
      if (!live()) return;
      if (key) this.asked(true);
      forward = key !== 'back';
      index = move();
    }
  }
}
