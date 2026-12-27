import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Item } from '../model';
import { DEFAULTS, SlideOrder, Slideshow, readOptions, type Slides } from '../slideshow';

const times = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
const seeded = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

describe('the order', () => {
  it('goes round, in order', () => {
    const o = new SlideOrder(3, false);
    expect(times(5, () => o.next())).toEqual([0, 1, 2, 0, 1]);
  });

  it('shuffled, shows each once a round and never one twice running', () => {
    for (let seed = 0; seed < 200; seed++) {
      const o = new SlideOrder(4, true, seeded(seed)), all = times(20, () => o.next());
      for (let r = 0; r < 20; r += 4) expect(new Set(all.slice(r, r + 4)).size).toBe(4);
      all.slice(1).forEach((s, i) => expect(s).not.toBe(all[i]));
    }
  });

  it('retraces its steps, then goes on the same way', () => {
    const o = new SlideOrder(50, true, seeded(1)), seen = times(4, () => o.next());
    expect(times(4, () => o.back())).toEqual([seen[2], seen[1], seen[0], seen[0]]);
    expect(times(3, () => o.next())).toEqual(seen.slice(1));
  });

  it('says what is coming', () => {
    const o = new SlideOrder(10, true, seeded(2));
    o.next();
    const ahead = o.peek(2);
    expect(times(2, () => o.next())).toEqual(ahead);
    o.back();
    expect(o.peek(2)[0]).toBe(ahead[1]);
  });

  it('manages one slide, and a long night', () => {
    const one = new SlideOrder(1, true), o = new SlideOrder(7, true, seeded(3)), counts = Array(7).fill(0);
    expect(times(3, () => one.next())).toEqual([0, 0, 0]);
    for (let i = 0; i < 7000; i++) counts[o.next()]++;
    expect(counts).toEqual(Array(7).fill(1000));
  });
});

describe('the slideshow', () => {
  const photos = times(20, (i) => ({ id: String(i), fileId: String(i) }) as Item);
  let bad: Set<string>, loads: Map<string, Promise<string>>, slow: number, kept: number[], loaded: string[], expected: string[], show: Slideshow;
  const slides: Slides = {
    expect: (items) => { expected = items.map((i) => i.id); },
    // Like the real one, it doesn't fetch a photo again that is here or on its way.
    loadPhoto: (i) => {
      loaded.push(i.id);
      let load = loads.get(i.id);
      if (!load) {
        load = new Promise<string>((ok, no) => { setTimeout(() => { if (bad.has(i.id)) { loads.delete(i.id); no(new Error('no')); } else ok(`p${i.id}`); }, slow); });
        loads.set(i.id, load);
      }
      return load;
    },
    loadCover: async (i) => `c${i.id}`,
    kept: async () => kept,
  };
  const at = () => show.state.slide?.item.id;
  const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);
  const play = async (of = photos) => { show = new Slideshow(slides, of, new SlideOrder(of.length, false), 10); show.start(); await pass(0.1); };

  beforeEach(() => { vi.useFakeTimers(); bad = new Set(); loads = new Map(); slow = 10; kept = []; loaded = []; });
  afterEach(() => { show.stop(); vi.useRealTimers(); });

  it('changes on time, with the next two ready', async () => {
    await play();
    expect(at()).toBe('0');
    expect(expected).toEqual(['0', '1', '2']);
    expect(new Set(loaded)).toEqual(new Set(['0', '1', '2']));
    await pass(9.8);
    expect(at()).toBe('0');
    await pass(0.3);
    expect([at(), show.state.before!.item.id, show.state.slide!.number]).toEqual(['1', '0', 2]);
  });

  it('steps either way at once, and starts the time again', async () => {
    await play();
    await pass(8);
    show.press('next');
    await pass(0.1);
    expect(at()).toBe('1');
    await pass(9);
    expect(at()).toBe('1');
    show.press('back');
    await pass(0.1);
    expect(at()).toBe('0');
  });

  it('holds while paused, still steps, and goes on after', async () => {
    await play();
    show.pause(true);
    await pass(3600);
    expect(at()).toBe('0');
    show.press('next');
    await pass(0.1);
    expect(at()).toBe('1');
    await pass(60);
    expect(at()).toBe('1');
    show.pause(false);
    await pass(9);
    expect(at()).toBe('1');
    await pass(1.2);
    expect(at()).toBe('2');
  });

  it('goes on from the same photo after the TV was away', async () => {
    await play();
    await pass(10.1);
    show.stop();
    await pass(3600);
    expect(at()).toBe('1');
    show.start();
    await pass(9);
    expect(at()).toBe('1');
    await pass(1.2);
    expect(at()).toBe('2');
  });

  it('keeps the photo up while a slow one comes, and skips one that never does', async () => {
    await play();
    slow = 25_000;
    // 3 is asked for at 10 s, when 1 goes up, and isn't here when its turn comes at 30.
    await pass(33);
    expect(at()).toBe('2');
    await pass(3);
    expect(at()).toBe('3');
    slow = 1e9;
    await pass(60);
    expect(at()).toBe('4');
    slow = 10;
    await pass(40);
    expect(Number(at())).toBeGreaterThan(4);
  });

  it('passes over photos that won’t open', async () => {
    bad = new Set(['1', '3']);
    await play();
    await pass(10.2);
    expect(at()).toBe('2');
    await pass(10.2);
    expect(at()).toBe('4');
  });

  it('plays what the TV has kept when the server is gone', async () => {
    await play();
    loads.clear();
    bad = new Set(photos.map((p) => p.id).filter((id) => id !== '7'));
    kept = [7];
    await pass(10.5);
    expect(at()).toBe('7');
  });

  it('says so when nothing opens, without spinning, and recovers', async () => {
    bad = new Set(photos.map((p) => p.id));
    await play();
    await pass(1);
    expect(show.state.stuck).toBe(true);
    const tries = loaded.length;
    await pass(60);
    expect(loaded.length - tries).toBeLessThanOrEqual(6);
    bad.clear();
    await pass(16);
    expect(at()).toBeDefined();
    expect(show.state.stuck).toBe(false);
  });

  it('shows that a photo asked for is on its way, and only then', async () => {
    await play();
    loads.clear();
    slow = 5_000;
    await pass(10);
    expect(show.state.coming).toBe(false);
    await pass(6);
    expect(at()).toBe('1');
    loads.clear();
    show.press('next');
    await pass(1);
    expect([at(), show.state.coming]).toEqual(['1', true]);
    await pass(5);
    expect([at(), show.state.coming]).toEqual(['2', false]);
  });

  it('is content with one photo', async () => {
    await play([photos[0]]);
    await pass(35);
    expect(at()).toBe('0');
    expect(show.state.slide!.number).toBe(4);
  });
});

it('reads the options it kept, and forgives what it can’t', () => {
  const chosen = { source: { is: 'album', id: 'a', title: 'Trip' }, seconds: 30, shuffle: false, motion: false, dates: true } as const;
  expect(readOptions(structuredClone(chosen))).toEqual(chosen);
  for (const junk of [undefined, null, 'x', {}, { source: { is: 'album' }, seconds: 7, shuffle: 'yes' }]) expect(readOptions(junk)).toEqual(DEFAULTS);
});
