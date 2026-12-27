// Reads the HEIC files phones make: one HEVC picture, usually cut into 512-pixel tiles. Taken apart, the
// tiles can be converted several at a time and shrunk as they come, where the whole of a 48-megapixel
// photo doesn't fit in the TV's memory. (The TV's browser says it can decode HEVC itself, but can't.)
// Only what phones write is understood; anything else is refused, and converted whole.

export interface Heif {
  width: number; height: number; columns: number; rows: number; tileWidth: number; tileHeight: number;
  /** Left to right, top to bottom, each a HEIC file of its own. */
  tiles: (() => Uint8Array)[];
  /** The numbers are Display P3's, as an iPhone's are, which the converter doesn't know. */
  p3: boolean;
  /** Applied in this order once the picture is put together. */
  turns: ({ rotate: 90 | 180 | 270 } | { mirror: 'horizontal' | 'vertical' })[];
}

class Unsupported extends Error {}
const refuse = (why: string): never => { throw new Unsupported(why); };

/** A run of bytes read in order. Reading past the end throws, which refuses the file. */
class Reader {
  private readonly view: DataView;
  constructor(readonly bytes: Uint8Array, public at = 0) { this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); }
  uint(size: number): number {
    let value = 0;
    for (let i = 0; i < size; i++) value = value * 256 + this.view.getUint8(this.at++);
    return value;
  }
  text(): string { const v = String.fromCharCode(...this.bytes.subarray(this.at, this.at + 4)); this.at += 4; return v; }
  take(size: number): Uint8Array {
    if (size < 0 || this.at + size > this.bytes.length) refuse('cut short');
    return this.bytes.subarray(this.at, this.at += size);
  }
  get more(): boolean { return this.at < this.bytes.length; }
}

interface Box { type: string; body: Uint8Array }
function* boxes(bytes: Uint8Array): Generator<Box> {
  const r = new Reader(bytes);
  while (r.at + 8 <= bytes.length) {
    const start = r.at;
    let size = r.uint(4);
    const type = r.text();
    if (size === 1) size = r.uint(8);
    if (size === 0) size = bytes.length - start;
    yield { type, body: r.take(size - (r.at - start)) };
  }
}
const find = (all: Box[], type: string) => all.find((b) => b.type === type)?.body ?? refuse(`no ${type}`);
/** A box that starts with its version and flags. */
const full = (body: Uint8Array) => { const r = new Reader(body), version = r.uint(1); return { r, version, flags: r.uint(3) }; };

const join = (...parts: (Uint8Array | number[])[]) => {
  const all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
};
const u16 = (n: number) => [n >> 8 & 255, n & 255], u32 = (n: number) => [...u16(n >>> 16), ...u16(n)];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const box = (type: string, ...body: (Uint8Array | number[])[]) => { const all = join(...body); return join(u32(all.length + 8), ascii(type), all); };

/** The smallest HEIC there can be: one tile, and what it takes to decode it. */
function fileOf(tile: Uint8Array, properties: Box[]): Uint8Array {
  const ftyp = box('ftyp', ascii('heic'), u32(0), ascii('mif1heic'));
  const meta = (at: number) => box('meta', u32(0),
    box('hdlr', u32(0), u32(0), ascii('pict'), u32(0), u32(0), u32(0), [0]), box('pitm', u32(0), u16(1)),
    box('iinf', u32(0), u16(1), box('infe', [2, 0, 0, 0], u16(1), u16(0), ascii('hvc1'), [0])),
    box('iloc', u32(0), [0x44, 0], u16(1), u16(1), u16(0), u16(1), u32(at), u32(tile.length)),
    box('iprp', box('ipco', ...properties.map((p) => box(p.type, p.body))), box('ipma', u32(0), u32(1), u16(1), [properties.length], properties.map((p, i) => (p.type === 'hvcC' ? 0x80 : 0) | (i + 1)))));
  return join(ftyp, meta(ftyp.length + meta(0).length + 8), box('mdat', tile));
}

export function readHeif(file: Uint8Array): Heif {
  const meta = [...boxes(find([...boxes(file)], 'meta').subarray(4))];

  const pitm = full(find(meta, 'pitm')), primary = pitm.r.uint(pitm.version ? 4 : 2);

  const types = new Map<number, string>(), iinf = full(find(meta, 'iinf'));
  iinf.r.uint(iinf.version ? 4 : 2);
  for (const { type, body } of boxes(iinf.r.bytes.subarray(iinf.r.at))) {
    if (type !== 'infe') continue;
    const { r, version } = full(body);
    if (version < 2) continue;
    const id = r.uint(version === 2 ? 2 : 4);
    r.uint(2);
    types.set(id, r.text());
  }

  // Where each item's bytes are: in the file, or in the `idat` box beside this one.
  const idat = meta.find((b) => b.type === 'idat')?.body, places = new Map<number, () => Uint8Array>();
  {
    const { r, version } = full(find(meta, 'iloc')), sizes = r.uint(2);
    const [offsetSize, lengthSize, baseSize, indexSize] = [sizes >> 12, (sizes >> 8) & 15, (sizes >> 4) & 15, version ? sizes & 15 : 0];
    for (let n = r.uint(version < 2 ? 2 : 4); n > 0; n--) {
      const id = r.uint(version < 2 ? 2 : 4), method = version ? r.uint(2) & 15 : 0;
      r.uint(2);
      const base = r.uint(baseSize), extents: [number, number][] = [];
      for (let e = r.uint(2); e > 0; e--) { r.uint(indexSize); extents.push([base + r.uint(offsetSize), r.uint(lengthSize)]); }
      places.set(id, () => {
        const from = method === 0 ? file : method === 1 && idat ? idat : refuse('stored in a way not understood');
        const parts = extents.map(([at, length]) => new Reader(from, at).take(length));
        return parts.length === 1 ? parts[0] : join(...parts);
      });
    }
  }
  const bytesOf = (id: number) => (places.get(id) ?? refuse(`no item ${id}`))();

  const iprp = [...boxes(find(meta, 'iprp'))], kinds = [...boxes(find(iprp, 'ipco'))], has = new Map<number, Box[]>();
  for (const box of iprp) {
    if (box.type !== 'ipma') continue;
    const { r, version, flags } = full(box.body);
    for (let n = r.uint(4); n > 0; n--) {
      const id = r.uint(version ? 4 : 2), list: Box[] = [];
      for (let p = r.uint(1); p > 0; p--) {
        const index = flags & 1 ? r.uint(2) & 0x7fff : r.uint(1) & 0x7f;
        if (index) list.push(kinds[index - 1] ?? refuse('a missing property'));
      }
      has.set(id, list);
    }
  }
  const sizeOf = (id: number) => { const { r } = full(find(has.get(id) ?? [], 'ispe')); return [r.uint(4), r.uint(4)]; };

  const [width, height] = sizeOf(primary), turns: Heif['turns'] = [];
  for (const { type, body } of has.get(primary) ?? []) {
    if (type === 'irot' && body[0] & 3) turns.push({ rotate: (360 - (body[0] & 3) * 90) as 90 | 180 | 270 });
    if (type === 'imir') turns.push({ mirror: body[0] & 1 ? 'horizontal' : 'vertical' });
    if (type === 'clap') refuse('a crop');
  }

  let ids = [primary], columns = 1, rows = 1;
  if (types.get(primary) === 'grid') {
    const g = new Reader(bytesOf(primary), 1), wide = g.uint(1) & 1 ? 4 : 2;
    rows = g.uint(1) + 1;
    columns = g.uint(1) + 1;
    if (g.uint(wide) !== width || g.uint(wide) !== height) refuse('two sizes');
    ids = [];
    const { r, version } = full(find(meta, 'iref'));
    for (const { type, body } of boxes(r.bytes.subarray(r.at))) {
      const ref = new Reader(body), size = version ? 4 : 2;
      if (type === 'dimg' && ref.uint(size) === primary) for (let n = ref.uint(2); n > 0; n--) ids.push(ref.uint(size));
    }
  }
  if (ids.length !== columns * rows || ids.some((id) => types.get(id) !== 'hvc1')) refuse('not HEVC tiles');
  const [tileWidth, tileHeight] = sizeOf(ids[0]);
  if (ids.some((id) => { const [w, h] = sizeOf(id); return w !== tileWidth || h !== tileHeight; })) refuse('tiles of different sizes');
  if (tileWidth * columns < width || tileHeight * rows < height) refuse('tiles that don’t cover it');
  const colours = [primary, ids[0]].flatMap((id) => (has.get(id) ?? []).filter((p) => p.type === 'colr'));
  const nclx = colours.find((c) => String.fromCharCode(...c.body.subarray(0, 4)) === 'nclx');
  const p3 = nclx ? nclx.body[5] === 12 : colours.some((c) => /P\0*3/.test(new TextDecoder('latin1').decode(c.body)));
  const tiles = ids.map((id) => () => fileOf(bytesOf(id), [...(has.get(id) ?? []).filter((p) => p.type === 'hvcC' || p.type === 'ispe' || p.type === 'pixi'), ...(nclx ? [nclx] : [])]));
  return { width, height, columns, rows, tileWidth, tileHeight, tiles, p3, turns };
}

/** Drawn by the processor. The graphics chip is busy with the screen, and on the TV held it up for over a second. */
export const drawingOn = (canvas: OffscreenCanvas) => canvas.getContext('2d', { willReadFrequently: true })!;

export type Convert = (file: Blob) => Promise<ImageBitmap>;

/** The picture, about `edge` long, the right way up. Each of `converters` takes the next tile as it is done with one. */
export async function drawHeif(heif: Heif, edge: number, converters: Convert[], cancelled: () => boolean = () => false): Promise<OffscreenCanvas> {
  const scale = Math.min(1, edge / Math.max(heif.width, heif.height));
  // Whole pixels, or the edges between tiles would show as faint lines.
  const w = Math.ceil(heif.tileWidth * scale), h = Math.ceil(heif.tileHeight * scale);
  let canvas = new OffscreenCanvas(Math.round(heif.width * w / heif.tileWidth), Math.round(heif.height * h / heif.tileHeight)), next = 0;
  const context = drawingOn(canvas);
  context.imageSmoothingQuality = 'high';
  await Promise.all(converters.map(async (convert) => {
    while (next < heif.tiles.length && !cancelled()) {
      const i = next++, tile = await convert(new Blob([heif.tiles[i]() as BlobPart]));
      context.drawImage(tile, (i % heif.columns) * w, Math.floor(i / heif.columns) * h, w, h);
      tile.close();
    }
  }));
  if (cancelled()) throw new Error('Cancelled.');
  if (heif.p3) {
    const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
    context.putImageData(new ImageData(data, width, height, { colorSpace: 'display-p3' }), 0, 0);
  }
  for (const turn of heif.turns) {
    const sideways = 'rotate' in turn && turn.rotate !== 180;
    const turned = new OffscreenCanvas(sideways ? canvas.height : canvas.width, sideways ? canvas.width : canvas.height), c = drawingOn(turned);
    c.translate(turned.width / 2, turned.height / 2);
    if ('rotate' in turn) c.rotate(turn.rotate * Math.PI / 180); else c.scale(turn.mirror === 'horizontal' ? -1 : 1, turn.mirror === 'vertical' ? -1 : 1);
    c.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    canvas = turned;
  }
  return canvas;
}
