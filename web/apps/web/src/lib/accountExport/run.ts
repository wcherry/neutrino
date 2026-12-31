/**
 * Export everything in an account (`agent_docs/account-export.md`).
 *
 * It runs here and not on the server because only this device can decrypt the files. One file that
 * can't be read is noted and passed over; a server that can't be reached is waited for; a disk that
 * can't be written to stops the export, which can then be carried on.
 */

import { ApiClientError, isOoxmlMime, isUnreachable } from '@neutrino/api-core';
import type { FileItem } from '@neutrino/api-drive';
import type { CalendarExportFile } from '@neutrino/api-calendar';
import type { PlacePayload } from '@neutrino/e2e-crypto';
import { planFiles, takenOn, type CollectApi, type PlannedFile } from './collect';
import { convert, needsConverting } from './convert';
import { csv, DIAGRAM_MIME, DRAWING_MIME, Paths, safeName } from './names';
import { piecesOf, type ExportTarget, type Pieces } from './target';

export interface ExportSource extends CollectApi {
  /** A file's decrypted bytes, as they are read. Null for a document that was never written in. */
  open(file: FileItem): Promise<Pieces | null>;
  exportCalendars(): Promise<{ files: CalendarExportFile[] }>;
  /** The saved places this device can open, and how many it can't. */
  places(): Promise<{ places: PlacePayload[]; unreadable: number }>;
}

export interface ExportFailure {
  path: string;
  reason: string;
}

export interface ExportProgress {
  /** Null while the account is being looked through. */
  total: number | null;
  done: number;
  current: string | null;
  /** The server can't be reached; the export is waiting for it. */
  waiting: boolean;
  failures: number;
}

export interface ExportResult {
  files: number;
  calendars: number;
  failures: ExportFailure[];
}

/** The export stopped before the end, and can be carried on. */
export class ExportStopped extends Error {
  constructor(message: string, readonly reason: 'user' | 'server' | 'signed-out' | 'disk') {
    super(message);
    this.name = 'ExportStopped';
  }
}

/** Files on their way at once, and how much they may hold in memory between them. */
const AT_ONCE = 4;
const BYTES_AT_ONCE = 96 * 1024 * 1024;
/** Waits between tries at a server that can't be reached: about ten minutes in all. */
const WAITS = [1, 2, 4, 8, 15, 30, 60, 60, 120, 120, 180].map((s) => s * 1000);

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });

const reasonOf = (err: unknown) => (err instanceof Error && err.message ? err.message : 'It could not be read.');

export async function runExport({ source, target, userId, signal, onProgress, today, wait = sleep }: {
  source: ExportSource;
  target: ExportTarget;
  userId: string;
  signal: AbortSignal;
  onProgress: (progress: ExportProgress) => void;
  today: string;
  wait?: typeof sleep;
}): Promise<ExportResult> {
  const progress: ExportProgress = { total: null, done: 0, current: null, waiting: false, failures: 0 };
  const report = (change: Partial<ExportProgress>) => onProgress(Object.assign(progress, change) && { ...progress });
  const failures: ExportFailure[] = [];
  const fail = (path: string, reason: string) => {
    failures.push({ path, reason });
    report({ failures: failures.length });
  };
  const checkStopped = () => {
    if (signal.aborted) throw new ExportStopped('The export was stopped.', 'user');
  };

  /** Ask the server, waiting for it if it can't be reached. */
  async function ask<T>(question: () => Promise<T>): Promise<T> {
    for (let tries = 0; ; tries++) {
      checkStopped();
      try {
        const answer = await question();
        if (progress.waiting) report({ waiting: false });
        return answer;
      } catch (err) {
        checkStopped();
        if (err instanceof ApiClientError && err.statusCode === 401) {
          throw new ExportStopped('You were signed out. Sign in and continue the export.', 'signed-out');
        }
        const busy = err instanceof ApiClientError && err.statusCode === 429;
        if (!busy && !isUnreachable(err)) throw err;
        if (tries >= WAITS.length) {
          throw new ExportStopped('The server can’t be reached. Continue the export when it can.', 'server');
        }
        report({ waiting: true });
        await wait(WAITS[tries], signal);
      }
    }
  }

  /** Write, telling apart a file that can't be read (passed over) from a disk that can't be written. */
  async function write(path: string, pieces: Pieces, options?: Parameters<ExportTarget['write']>[2]): Promise<void> {
    let unreadable: { err: unknown } | null = null;
    async function* watched(): Pieces {
      try {
        for await (const piece of pieces) {
          checkStopped();
          yield piece;
        }
      } catch (err) {
        unreadable = { err };
        throw err;
      }
    }
    try {
      await target.write(path, watched(), options);
    } catch (err) {
      if (unreadable) throw (unreadable as { err: unknown }).err;
      throw new ExportStopped(
        err instanceof DOMException && err.name === 'QuotaExceededError'
          ? 'The disk is full. Make some room, then continue the export.'
          : `The export could not be written: ${reasonOf(err)}`,
        'disk',
      );
    }
  }

  const writeText = (path: string, text: string, type = 'text/plain') => write(path, piecesOf(new Blob([text], { type })));

  // ── What there is ────────────────────────────────────────────────────────
  report({});
  const plan = await planFiles(
    {
      getFolderContents: (id, query) => ask(() => source.getFolderContents(id, query)),
      listPhotosByFiles: (ids) => ask(() => source.listPhotosByFiles(ids)),
      listAlbums: () => ask(() => source.listAlbums()),
      listAlbumPhotos: (id) => ask(() => source.listAlbumPhotos(id)),
    },
    userId, target.done, signal,
  ).catch((err) => { checkStopped(); throw err; });
  const calendars = (await ask(() => source.exportCalendars())).files;
  const { places, unreadable: lockedPlaces } = await ask(() => source.places());
  const pathOf = new Map(plan.map((p) => [p.file.id, p.path]));
  const todo = plan.filter((p) => !target.done.has(p.file.id));
  report({ total: plan.length, done: plan.length - todo.length });

  // ── The files ────────────────────────────────────────────────────────────
  async function exportFile({ file, path }: PlannedFile): Promise<void> {
    const options = { fileId: file.id, modified: dateOf(file.updatedAt), sizeHint: file.sizeBytes };
    const pieces = await ask(() => source.open(file));
    const canBeEmpty = !isOoxmlMime(file.mimeType) && file.mimeType !== DIAGRAM_MIME && file.mimeType !== DRAWING_MIME;
    if (!pieces && !canBeEmpty) {
      fail(path, 'It is empty: it was made and never written in.');
      return;
    }
    if (!needsConverting(file.mimeType)) {
      await write(path, pieces ?? piecesOf(new Blob([])), options);
      return;
    }
    const bytes = pieces ? await gather(pieces) : new Uint8Array();
    const parts = await convert({ name: file.name, mimeType: file.mimeType, path }, bytes, (id) => pathOf.get(id));
    const dot = path.lastIndexOf('.');
    for (const { suffix, blob } of parts) {
      await write(path.slice(0, dot) + suffix + path.slice(dot), piecesOf(blob), { ...options, fileId: undefined });
    }
    target.markDone(file.id, path);
  }

  let stopped: unknown = null;
  let inFlight = 0;
  let wake: (() => void)[] = [];
  const queue = [...todo];
  async function worker(): Promise<void> {
    for (;;) {
      // A large file waits until the small ones ahead of it are out of memory.
      while (!stopped && queue.length && inFlight && inFlight + queue[0].file.sizeBytes > BYTES_AT_ONCE) {
        await new Promise<void>((resolve) => { wake.push(resolve); });
      }
      const next = queue.shift();
      if (stopped || !next) return;
      inFlight += next.file.sizeBytes;
      try {
        checkStopped();
        report({ current: next.path });
        await exportFile(next);
      } catch (err) {
        if (err instanceof ExportStopped) stopped ??= err;
        else fail(next.path, reasonOf(err));
      }
      inFlight -= next.file.sizeBytes;
      wake.forEach((w) => w());
      wake = [];
      if (!stopped) report({ done: progress.done + 1 });
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  if (stopped) {
    await target.pause().catch(() => {});
    throw stopped;
  }

  // ── Calendars, the lists, the summary ────────────────────────────────────
  let saved = 0;
  try {
    const failed = new Set(failures.map((f) => f.path));
    const paths = new Paths();
    for (const { name, kind, ics } of calendars) {
      await writeText(paths.unique(kind === 'calendar' ? 'Calendars' : 'Tasks', `${safeName(name)}.ics`), ics, 'text/calendar');
    }
    if (places.length) {
      await writeText('Calendars/saved places.csv', csv([
        ['name', 'latitude', 'longitude', 'radius in metres'],
        ...places.map((p) => [p.name, p.lat, p.lng, p.radiusM]),
      ]), 'text/csv');
    }
    if (lockedPlaces) fail('Calendars/saved places.csv', `${lockedPlaces} of your saved places could not be opened.`);
    const written = plan.filter((p) => !failed.has(p.path));
    saved = written.length;
    const photos = written.filter((p) => p.photo || p.path.startsWith('Photos/'));
    if (photos.length) await writeText('photos.csv', photosCsv(photos), 'text/csv');
    await writeText('files.csv', csv([
      ['path', 'created', 'modified', 'starred'],
      ...written.map(({ path, file }) => [path, file.createdAt, file.updatedAt, file.isStarred ? 'yes' : '']),
    ]), 'text/csv');
    await writeText('README.txt', summary({ today, files: written.length, photos: photos.length, calendars, places: places.length, failures }));
    await target.finish();
  } catch (err) {
    await target.pause().catch(() => {});
    throw err;
  }
  report({ current: null });
  return { files: saved, calendars: calendars.length, failures };
}

async function gather(pieces: Pieces): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const piece of pieces) parts.push(piece);
  if (parts.length === 1) return parts[0];
  return new Uint8Array(await new Blob(parts as Uint8Array<ArrayBuffer>[]).arrayBuffer());
}

/** The server's times are UTC and don't say so. */
function dateOf(iso: string): Date | undefined {
  const date = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function photosCsv(photos: PlannedFile[]): string {
  return csv([
    ['path', 'taken', 'albums', 'latitude', 'longitude', 'camera', 'starred', 'archived'],
    ...photos.map(({ path, file, photo, albums }) => {
      const exif = photo?.metadata?.exif;
      return [
        path, takenOn(file, photo), albums.join('; '), exif?.gpsLatitude, exif?.gpsLongitude,
        [exif?.make, exif?.model].filter(Boolean).join(' '),
        photo?.isStarred || file.isStarred ? 'yes' : '', photo?.isArchived ? 'yes' : '',
      ];
    }),
  ]);
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

function summary({ today, files, photos, calendars, places, failures }: {
  today: string; files: number; photos: number; calendars: CalendarExportFile[]; places: number; failures: ExportFailure[];
}): string {
  const lines = [
    `Everything in your Neutrino account, exported on ${today}.`,
    '',
    'These files are not encrypted. Anyone who can open this folder can read them.',
    '',
    'WHAT IS HERE',
    '',
    'Drive: your files, in their folders. Documents are Word files, spreadsheets are Excel files,',
    '  presentations are PowerPoint files, and notes and lists are Markdown text. Diagrams are SVG',
    '  pictures, and drawings are OpenRaster files, which Krita and GIMP open.',
    'Photos: pictures and videos that were in no folder, by the month they were taken.',
    `photos.csv: the date, place and albums of ${count(photos, 'photo')}, wherever it is saved.`,
    'files.csv: when each file was created and last changed.',
  ];
  if (calendars.length || places) {
    lines.push('Calendars and Tasks: files that other calendar apps can import:');
    for (const c of calendars) {
      const what = c.kind === 'calendar' ? count(c.count, 'event') : c.kind === 'tasks' ? count(c.count, 'task') : count(c.count, 'reminder');
      lines.push(`  ${c.name}: ${what}`);
    }
    if (places) lines.push(`  saved places.csv: ${count(places, 'place')}`);
  }
  lines.push(
    '',
    'WHAT COULD NOT BE EXPORTED',
    '',
    ...(failures.length ? failures.map((f) => `${f.path}: ${f.reason}`) : ['Nothing: every file was saved.']),
    '',
    'WHAT IS LEFT OUT',
    '',
    '- Photos in your locked folder. Unlock the ones you want and export again.',
    '- Files in the trash, and earlier versions of files.',
    '- Files other people shared with you, and files in team spaces. They belong to them.',
    '- Comments, except those saved inside a document.',
    '- Shortcuts, tags, people found in photos, and your settings.',
    '- Notes written on the attachments of an event.',
    '',
    `${count(files, 'file')} in all.`,
    '',
  );
  return lines.join('\r\n');
}
