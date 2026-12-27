// The heavy half of the library, run in a worker: reading the server's lists, putting tens of thousands of
// photos in order, and telling whether anything changed. On the page's thread it froze the TV for seconds.
import { homeRows, isDriveOnly, ofFile, ofPhoto, originalOf, timeline, visible, type FileDto, type Item, type Month, type PhotoDto, type Row } from './model';

export type Step =
  /** The listing as this TV last kept it, asked for again when it is to be shown. */
  | { is: 'saved'; bytes: Uint8Array; show: boolean }
  /** One page each, as the server sent it. The answer is how many it held, and of how many. */
  | { is: 'photos' | 'files' | 'trash'; bytes: Uint8Array }
  /** `drive` is whether Drive's half could be had. */
  | { is: 'finish'; drive: boolean };

/** Photos as places in the whole list; null is all of them. */
export interface SentRow extends Omit<Row, 'photos' | 'shown'> { photos: number[] | null; shown: number[] }
export interface Arranged { months: Month[]; rows: SentRow[] }
export interface Answer { count: number; total: number; /** Null when there is nothing new to show. */ arranged: Arranged | null; /** To keep, when it changed. */ bytes: Uint8Array | null; driveOnly: number }

/** Handing over the whole list at once would itself hold up the page. */
const PART = 1000;
const nothing: Answer = { count: 0, total: 0, arranged: null, bytes: null, driveOnly: 0 };

export class Arranger {
  private saved: Item[] = [];
  private savedText = '';
  private items: Item[] = [];
  private readonly known = new Set<string>();
  private readonly files = new Map<string, FileDto>();

  /** `part` is given the photos in order, before the answer that arranges them. */
  async step(step: Step, part: (items: Item[]) => void | Promise<void>): Promise<Answer> {
    const text = 'bytes' in step ? new TextDecoder().decode(step.bytes) : '';
    switch (step.is) {
      case 'saved':
        this.savedText = text;
        this.saved = JSON.parse(text) as Item[];
        return step.show ? this.show(visible(this.saved), part) : nothing;
      case 'photos': {
        const { photos } = JSON.parse(text) as { photos: PhotoDto[] };
        for (const p of photos) { this.known.add(p.fileId); if (!p.isArchived && !p.deletedAt) this.items.push(ofPhoto(p)); }
        return { ...nothing, count: photos.length };
      }
      case 'trash': {
        const { photos } = JSON.parse(text) as { photos: PhotoDto[] };
        for (const p of photos) this.known.add(p.fileId);
        return { ...nothing, count: photos.length };
      }
      case 'files': {
        const { files, total } = JSON.parse(text) as { files: FileDto[]; total: number };
        for (const f of files) this.files.set(f.id, f);
        return { ...nothing, count: files.length, total };
      }
      case 'finish': {
        // When Drive's half can't be had, the images already shown stay.
        const others = step.drive
          ? [...this.files.values()].filter((f) => !this.known.has(f.id) && originalOf(f.name) === null).map(ofFile)
          : this.saved.filter((i) => isDriveOnly(i) && !this.known.has(i.fileId));
        const photos = visible([...this.items, ...others]), now = JSON.stringify(photos), driveOnly = photos.filter(isDriveOnly).length;
        if (now === this.savedText) return { ...nothing, count: photos.length, driveOnly };
        return { ...await this.show(photos, part), bytes: new TextEncoder().encode(now), driveOnly };
      }
    }
  }

  private async show(photos: Item[], part: (items: Item[]) => void | Promise<void>): Promise<Answer> {
    const now = new Date(), t = timeline(photos, now), places = new Map(photos.map((p, i) => [p, i]));
    const rows = homeRows(t, now).map((r): SentRow => ({ ...r, photos: r.photos === photos ? null : r.photos.map((p) => places.get(p)!), shown: r.shown.map((p) => places.get(p)!) }));
    for (let i = 0; i < photos.length; i += PART) await part(photos.slice(i, i + PART));
    return { ...nothing, count: photos.length, arranged: { months: t.months, rows } };
  }
}
