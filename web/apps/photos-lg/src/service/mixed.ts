// Some Live Photo clips hold all their picture first and all their sound after it. LG's player refuses
// those (measured on a C4, webOS 26: "Format error"), though it plays the same clip with the two mixed.
// So the clip is served mixed: the same length and the same boxes, with its chunks in the order of time.
import type { Source } from './video';

const MAX_INDEX = 32 * 1024 * 1024;

interface Box { type: string; /** Where its content begins, and where it ends. */ from: number; to: number }

function* boxes(b: Buffer, from: number, to: number): Generator<Box> {
  while (from + 8 <= to) {
    let size = b.readUInt32BE(from), head = 8;
    if (size === 1) { size = Number(b.readBigUInt64BE(from + 8)); head = 16; } else if (size === 0) size = to - from;
    if (size < head || from + size > to) throw new RangeError('A box runs past its end.');
    yield { type: b.toString('latin1', from + 4, from + 8), from: from + head, to: from + size };
    from += size;
  }
}
const inside = (b: Buffer, box: Box, ...path: string[]): Box | undefined => path.reduce<Box | undefined>((at, type) => { if (at) for (const x of boxes(b, at.from, at.to)) if (x.type === type) return x; return undefined; }, box);

export async function bytes(source: Source, from: number, to: number): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const p of source.read(from, to)) parts.push(p);
  return Buffer.concat(parts);
}

interface Chunk { offset: number; /** Seconds into its track. */ time: number; /** Where the index says where it is. */ entry: number; wide: boolean }

function chunksOf(b: Buffer, track: Box): { kind: string; chunks: Chunk[] } | null {
  const handler = inside(b, track, 'mdia', 'hdlr'), clock = inside(b, track, 'mdia', 'mdhd'), table = inside(b, track, 'mdia', 'minf', 'stbl');
  const times = table && inside(b, table, 'stts'), groups = table && inside(b, table, 'stsc'), short = table && inside(b, table, 'stco'), offsets = short ?? (table && inside(b, table, 'co64'));
  if (!handler || !clock || !times || !groups || !offsets) return null;
  const scale = b.readUInt32BE(clock.from + (b[clock.from] === 1 ? 20 : 12)), wide = !short, width = wide ? 8 : 4;
  const runs = b.readUInt32BE(times.from + 4), kinds = b.readUInt32BE(groups.from + 4), count = b.readUInt32BE(offsets.from + 4), chunks: Chunk[] = [];
  let run = 0, left = runs ? b.readUInt32BE(times.from + 8) : 0, time = 0, group = 0;
  for (let i = 0; i < count; i++) {
    const entry = offsets.from + 8 + i * width;
    chunks.push({ offset: wide ? Number(b.readBigUInt64BE(entry)) : b.readUInt32BE(entry), time: time / scale, entry, wide });
    while (group + 1 < kinds && b.readUInt32BE(groups.from + 8 + (group + 1) * 12) <= i + 1) group++;
    for (let samples = b.readUInt32BE(groups.from + 12 + group * 12); samples > 0 && run < runs;) {
      const n = Math.min(samples, left);
      time += n * b.readUInt32BE(times.from + 12 + run * 8);
      samples -= n; left -= n;
      if (!left && ++run < runs) left = b.readUInt32BE(times.from + 8 + run * 8);
    }
  }
  return { kind: b.toString('latin1', handler.from + 8, handler.from + 12), chunks };
}

/** A stretch of what is served, and where it is really: in the file, or in the index made for it. */
interface Stretch { at: number; length: number; from: number; index?: Buffer }

class Mixed implements Source {
  readonly length: number;
  constructor(private readonly source: Source, private readonly stretches: Stretch[]) { this.length = source.length; }
  async* read(from: number, to: number): AsyncGenerator<Uint8Array> {
    for (const s of this.stretches) {
      const a = Math.max(from, s.at), z = Math.min(to, s.at + s.length), by = s.from - s.at;
      if (a >= z) continue;
      if (s.index) yield s.index.subarray(a + by, z + by); else yield* this.source.read(a + by, z + by);
    }
  }
  close(): void { this.source.close(); }
}

/** The boxes at the top of the file, by their heads alone. */
async function top(source: Source): Promise<Box[]> {
  const found: Box[] = [];
  for (let at = 0; at + 8 <= source.length && found.length < 64;) {
    const head = await bytes(source, at, Math.min(at + 16, source.length));
    let size = head.readUInt32BE(0), skip = 8;
    if (size === 1) { size = Number(head.readBigUInt64BE(8)); skip = 16; } else if (size === 0) size = source.length - at;
    if (size < skip || at + size > source.length) throw new RangeError('A box runs past its end.');
    found.push({ type: head.toString('latin1', 4, 8), from: at + skip, to: at + size });
    at += size;
  }
  return found;
}

/** The same video, with its picture and sound mixed if they were apart. Whatever it can't follow, it leaves as it is. */
export async function mixed(source: Source): Promise<Source> {
  try {
    const all = await top(source), index = all.find((x) => x.type === 'moov'), data = all.filter((x) => x.type === 'mdat');
    if (!index || data.length !== 1 || index.to - index.from > MAX_INDEX) return source;
    const [media] = data, b = await bytes(source, index.from, index.to), tracks: { kind: string; chunks: Chunk[] }[] = [];
    for (const box of boxes(b, 0, b.length)) if (box.type === 'trak') { const t = chunksOf(b, box); if (!t) return source; tracks.push(t); }
    const range = (kind: string) => { const o = tracks.filter((t) => t.kind === kind).flatMap((t) => t.chunks.map((c) => c.offset)); return o.length ? { first: Math.min(...o), last: Math.max(...o) } : null; };
    const picture = range('vide'), sound = range('soun');
    if (!picture || !sound || (picture.first < sound.last && sound.first < picture.last)) return source;

    // Each chunk moves with whatever follows it up to the next, so nothing in the file is lost.
    const starts = new Map<number, number>(), sounds = new Set(tracks.filter((t) => t.kind === 'soun').flatMap((t) => t.chunks.map((c) => c.offset)));
    for (const c of tracks.flatMap((t) => t.chunks)) {
      if (c.offset < media.from || c.offset >= media.to) return source;
      starts.set(c.offset, Math.min(c.time, starts.get(c.offset) ?? Infinity));
    }
    const places = [...starts].sort((x, y) => x[0] - y[0]).map(([offset, time], i, list) => ({ offset, time, length: (list[i + 1]?.[0] ?? media.to) - offset }));
    const moved = new Map<number, number>(), stretches: Stretch[] = [{ at: 0, length: places[0].offset, from: 0 }];
    let at = places[0].offset;
    // Sound first where two begin together, as cameras write it.
    for (const p of [...places].sort((x, y) => x.time - y.time || Number(sounds.has(y.offset)) - Number(sounds.has(x.offset)) || x.offset - y.offset)) {
      moved.set(p.offset, at);
      stretches.push({ at, length: p.length, from: p.offset });
      at += p.length;
    }
    stretches.push({ at: media.to, length: source.length - media.to, from: media.to });
    for (const c of tracks.flatMap((t) => t.chunks)) if (c.wide) b.writeBigUInt64BE(BigInt(moved.get(c.offset)!), c.entry); else b.writeUInt32BE(moved.get(c.offset)!, c.entry);

    // The index keeps its size, so it takes the place of the old one.
    const served = stretches.flatMap((s): Stretch[] => {
      const from = Math.max(s.at, index.from), to = Math.min(s.at + s.length, index.to);
      if (from >= to) return [s];
      return [{ ...s, length: from - s.at }, { at: from, length: to - from, from: from - index.from, index: b }, { at: to, length: s.at + s.length - to, from: s.from + to - s.at }];
    });
    console.info('video: picture and sound were apart');
    return new Mixed(source, served.filter((s) => s.length));
  } catch (e) {
    if (e instanceof RangeError) return source;
    throw e;
  }
}
