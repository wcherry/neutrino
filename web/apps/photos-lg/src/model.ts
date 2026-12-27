// What the library holds and how it is arranged. The Android TV app's Timeline, Memories and PhotoRow,
// ported with their tests, so both TVs show the same thing.

/** A photo record as the server sends it. */
export interface PhotoDto {
  id: string; fileId: string; fileName: string; mimeType: string; thumbnailUrl?: string | null; isStarred?: boolean; isArchived?: boolean;
  captureDate?: string | null; createdAt?: string | null; deletedAt?: string | null; metadata?: Record<string, unknown> | null;
}
export interface FileDto { id: string; name: string; mimeType?: string | null; createdAt?: string | null; coverThumbnailUrl?: string | null }
export interface AlbumDto { id: string; title: string; photoCount?: number; coverPhotoId?: string | null; createdAt?: string | null; updatedAt?: string | null }

/** Only what the TV draws: a library is tens of thousands of these. */
export interface Item {
  id: string; fileId: string; name: string; mime: string; cover: string | null; starred: boolean;
  /** When it was taken, or null; and when it arrived. Milliseconds. */
  taken: number | null; created: number;
  /** The Drive file of a Live Photo's clip, and the identifier the two halves share. */
  clip?: string; pair?: string; moves?: true;
}
export interface Album { id: string; title: string; count: number; coverId: string | null; updated: number }

/** The server's dates are UTC, and some come without saying so. */
export function instant(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const at = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`);
  return Number.isNaN(at) ? null : at;
}

const record = (v: unknown) => (v && typeof v === 'object' ? v as Record<string, unknown> : {});
const text = (v: unknown) => (typeof v === 'string' ? v : undefined);

export function ofPhoto(p: PhotoDto): Item {
  const device = record(p.metadata?.device), motion = record(p.metadata?.motionPhoto);
  const item: Item = { id: p.id, fileId: p.fileId, name: p.fileName, mime: p.mimeType, cover: p.thumbnailUrl ?? null, starred: !!p.isStarred, taken: instant(p.captureDate), created: instant(p.createdAt) ?? 0 };
  const clip = text(device.liveVideoFileID), pair = text(motion.contentIdentifier);
  if (clip) item.clip = clip;
  if (pair) item.pair = pair;
  if (clip || device.isLivePhoto === true || (motion.subtype === 'motion_photo_google' && isPhoto(item))) item.moves = true;
  return item;
}

const DRIVE_ONLY = 'drive:';
/** A picture that reached Drive without Photos. It has no record, so no capture date: it files under Drive's own. */
export const ofFile = (f: FileDto): Item => ({ id: DRIVE_ONLY + f.id, fileId: f.id, name: f.name, mime: f.mimeType ?? 'image/*', cover: f.coverThumbnailUrl ?? null, starred: false, taken: null, created: instant(f.createdAt) ?? 0 });
export const isDriveOnly = (item: Item) => item.id.startsWith(DRIVE_ONLY);
export const ofAlbum = (a: AlbumDto): Album => ({ id: a.id, title: a.title, count: a.photoCount ?? 0, coverId: a.coverPhotoId ?? null, updated: instant(a.updatedAt) ?? instant(a.createdAt) ?? 0 });

export const isPhoto = (item: Item) => item.mime.startsWith('image/');
export const isVideo = (item: Item) => item.mime.startsWith('video/');
/** When it was taken, or failing that when it arrived. */
export const dateOf = (item: Item) => item.taken ?? item.created;

/** The file a preview was made from; the name is the index. */
export function originalOf(previewName: string): string | null {
  const parts = previewName.split('.');
  return parts.length === 3 && parts[1] === 'preview' && parts[2] === 'jpg' ? parts[0] : null;
}

/** Newest first, always in the same order, with the clips of Live Photos hidden: they belong to their stills. */
export function visible(items: Item[]): Item[] {
  const clips = new Set<string>(), pairs = new Set<string>(), byPair = new Map<string, string>();
  for (const item of items) { if (item.clip) clips.add(item.clip); if (item.pair) { if (isPhoto(item)) pairs.add(item.pair); else if (isVideo(item)) byPair.set(item.pair, item.fileId); } }
  return items
    // The clip is about to go from the list, so its still has to know it.
    .map((item) => { const clip = !item.clip && item.pair && isPhoto(item) ? byPair.get(item.pair) : undefined; return clip ? { ...item, clip, moves: true as const } : item; })
    .filter((item) => !isVideo(item) || !(clips.has(item.fileId) || (item.pair && pairs.has(item.pair))))
    .sort((a, b) => dateOf(b) - dateOf(a) || b.created - a.created || (a.id < b.id ? -1 : 1));
}

export interface Month { key: string; title: string; subtitle: string; /** Its first photo's place in the whole list. */ start: number; count: number }
/** Photos newest first, and the months they fall into. */
export interface Timeline { photos: Item[]; months: Month[] }

const count = (n: number, one: string) => (n === 0 ? null : n === 1 ? `1 ${one}` : `${n.toLocaleString()} ${one}s`);

export function timeline(photos: Item[], today = new Date()): Timeline {
  const months: Month[] = [];
  let videos = 0;
  const close = () => {
    const month = months.at(-1);
    if (month) month.subtitle = [count(month.count - videos, 'photo'), count(videos, 'video')].filter(Boolean).join(' · ');
    videos = 0;
  };
  photos.forEach((photo, i) => {
    const date = new Date(dateOf(photo)), year = date.getFullYear(), key = `${year}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    if (months.at(-1)?.key !== key) {
      close();
      const name = date.toLocaleDateString(undefined, { month: 'long' });
      months.push({ key, title: year === today.getFullYear() ? name : `${name} ${year}`, subtitle: '', start: i, count: 0 });
    }
    months.at(-1)!.count++;
    if (isVideo(photo)) videos++;
  });
  close();
  return { photos, months };
}

/** Which month holds the photo at `index`. */
export function monthOf({ months }: Timeline, index: number): number {
  let low = 0, high = months.length - 1;
  while (low < high) { const mid = (low + high + 1) >> 1; if (months[mid].start <= index) low = mid; else high = mid - 1; }
  return low;
}

const DAYS_AROUND = 3;
const dayOf = (d: Date) => d.getMonth() * 32 + d.getDate();
const LEAP_DAY = 1 * 32 + 29;

/**
 * Photos taken on this day in past years or, when there are none, in the days around it. One without a
 * capture date is left out: the date it arrived is no memory.
 */
export function memories(photos: Item[], today: Date): { photos: Item[]; exact: boolean } | null {
  const around = new Set<number>();
  for (let i = -DAYS_AROUND; i <= DAYS_AROUND; i++) around.add(dayOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() + i)));
  // Three years in four have no day of its own for a photo from 29 February.
  if (around.has(LEAP_DAY - 1)) around.add(LEAP_DAY);
  // In the first days of January, last week is in "last year" too.
  const before = new Date(today.getFullYear(), today.getMonth() - 6, today.getDate()).getTime();
  const near = photos.filter((p) => p.taken !== null && p.taken < before && around.has(dayOf(new Date(p.taken))));
  const on = near.filter((p) => dayOf(new Date(p.taken!)) === dayOf(today));
  return on.length ? { photos: on, exact: true } : near.length ? { photos: near, exact: false } : null;
}

/** A row draws `shown`, some of `photos`; opening one goes on through all of them. */
export interface Row { key: string; title: string; photos: Item[]; shown: Item[]; captions?: string[]; more: boolean }
const SHOWN = 40, A_YEAR = 10;
export const FAVORITES = 'favorites';

export function homeRows({ photos }: Timeline, today: Date): Row[] {
  const rows: Row[] = [], past = memories(photos, today);
  if (past) {
    // One busy day would push every other year off the end.
    const years = new Map<number, number>();
    const shown = past.photos.filter((p) => { const y = new Date(p.taken!).getFullYear(), n = years.get(y) ?? 0; years.set(y, n + 1); return n < A_YEAR; });
    rows.push({ key: 'memories', title: past.exact ? 'On this day' : 'This week in past years', photos: past.photos, shown, captions: shown.map((p) => String(new Date(p.taken!).getFullYear())), more: false });
  }
  const row = (key: string, title: string, all: Item[]) => { if (all.length) rows.push({ key, title, photos: all, shown: all.slice(0, SHOWN), more: all.length > SHOWN }); };
  row('recent', 'Recent', photos);
  row(FAVORITES, 'Favorites', photos.filter((p) => p.starred));
  return rows;
}
