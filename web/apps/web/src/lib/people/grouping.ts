/**
 * Deciding which faces are the same person. A face's print is 128 numbers; the distance between two
 * prints is small for one person and large for two.
 */
import { resolvePerson, type Face, type FaceBox, type PeopleDocument, type Person, type PhotoFaces } from './document';

/** Closer than this is taken to be the same person. */
export const SAME = 0.42;
/** Closer than this is worth asking about. */
export const MAYBE = 0.55;

const LENGTH = 128;
/** The numbers stay within ±0.6, so one byte each loses about 0.015 of distance. */
const SCALE = 0.6 / 127;

export function packPrint(print: ArrayLike<number>): string {
  let s = '';
  for (let i = 0; i < LENGTH; i++) {
    s += String.fromCharCode(Math.max(-127, Math.min(127, Math.round(print[i]! / SCALE))) & 0xff);
  }
  return btoa(s);
}

export function unpackPrint(packed: string): Float32Array {
  const s = atob(packed);
  return Float32Array.from({ length: LENGTH }, (_, i) => ((s.charCodeAt(i) << 24) >> 24) * SCALE);
}

export function distance(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < LENGTH; i++) sum += (a[i]! - b[i]!) ** 2;
  return Math.sqrt(sum);
}

/** One person as their faces make them look: the average print, and the photos they are in. */
interface Look { id: string; named: boolean; mean: Float32Array; count: number; photos: Set<string>; not: Set<string> }

export type Looks = Map<string, Look>;

function addTo(looks: Looks, doc: PeopleDocument, id: string, fileId: string, face: Face) {
  let look = looks.get(id);
  if (!look) {
    look = { id, named: !!doc.people[id]?.name, mean: new Float32Array(LENGTH), count: 0, photos: new Set(), not: new Set() };
    looks.set(id, look);
  }
  look.photos.add(fileId);
  for (const n of face.not ?? []) look.not.add(resolvePerson(doc, n));
  if (!face.print) return;
  const print = unpackPrint(face.print);
  look.count += 1;
  for (let i = 0; i < LENGTH; i++) look.mean[i]! += (print[i]! - look.mean[i]!) / look.count;
}

export function looksOf(doc: PeopleDocument): Looks {
  const looks: Looks = new Map();
  for (const [fileId, photo] of Object.entries(doc.photos)) {
    for (const face of photo.faces) {
      if (face.person) addTo(looks, doc, resolvePerson(doc, face.person), fileId, face);
    }
  }
  return looks;
}

function overlap(a: FaceBox, b: FaceBox): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / (a.w * a.h + b.w * b.h - w * h);
}

export interface FoundFace { box: FaceBox; score: number; print: ArrayLike<number> }
export interface FoundPhoto { finder: number; bytes: number; ratio: number; faces: FoundFace[] }

/**
 * Records what the finder saw in one picture and says whose faces they are. A face where one was
 * already known keeps its person. `looks` is brought up to date with it, so a whole library can be
 * gone through without working everybody out again each time.
 */
export function placeFaces(
  doc: PeopleDocument,
  looks: Looks,
  fileId: string,
  found: FoundPhoto,
  now: number,
  newId: () => string,
): PeopleDocument {
  const before = doc.photos[fileId];
  const left = [...(before?.faces ?? [])];
  const people: Record<string, Person> = {};
  const faces = found.faces.map((f): Face => {
    const at = left.reduce((best, face, i) =>
      overlap(face.box, f.box) > (best < 0 ? 0.3 : overlap(left[best]!.box, f.box)) ? i : best, -1);
    const known = at < 0 ? undefined : left.splice(at, 1)[0];
    return { ...known, id: known?.id ?? newId(), box: f.box, score: f.score, print: packPrint(f.print) };
  });
  // Those the server had found are the user's own work if they are somebody's: kept though not seen.
  if (before?.finder === 0) faces.push(...left.filter((f) => f.person));

  // Nobody is in one picture twice, so whoever is already here is not a candidate.
  const here = new Set(faces.flatMap((f) => (f.person ? [resolvePerson(doc, f.person)] : [])));
  const waiting = faces.filter((f) => !f.person);
  // The surest match in the picture chooses first.
  const options = waiting
    .flatMap((face) => {
      const print = unpackPrint(face.print!);
      const not = new Set((face.not ?? []).map((id) => resolvePerson(doc, id)));
      return [...looks.values()]
        .filter((l) => l.count > 0 && !not.has(l.id))
        .map((l) => ({ face, id: l.id, d: distance(print, l.mean) }))
        .filter((o) => o.d <= SAME);
    })
    .sort((a, b) => a.d - b.d);
  for (const { face, id } of options) {
    if (face.person || here.has(id)) continue;
    face.person = id;
    here.add(id);
  }
  for (const face of waiting) {
    if (face.person) continue;
    face.person = newId();
    people[face.person] = { at: now };
  }

  const photo: PhotoFaces = { at: now, finder: found.finder, bytes: found.bytes, ratio: found.ratio, faces };
  const next = { ...doc, photos: { ...doc.photos, [fileId]: photo }, people: { ...doc.people, ...people } };
  const had = new Set(before?.faces.filter((f) => f.print).map((f) => f.id));
  for (const face of faces) {
    if (face.person && !had.has(face.id)) addTo(looks, next, resolvePerson(next, face.person), fileId, face);
  }
  return next;
}

/** Whether two groups of faces may be one person: not seen together, and nobody has said otherwise. */
const mayBeOne = (a: Look, b: Look) =>
  a.count > 0 && b.count > 0 && !a.not.has(b.id) && !b.not.has(a.id) && ![...a.photos].some((p) => b.photos.has(p));

/**
 * Joins groups that turn out to be one person now that more photos have been seen. A group without
 * a name joins one with; two people with names are never joined.
 */
export function joinGroups(doc: PeopleDocument, now: number): PeopleDocument {
  // Biggest first, so that small groups join large ones.
  const looks = [...looksOf(doc).values()].sort((a, b) => Number(b.named) - Number(a.named) || b.count - a.count);
  const people = { ...doc.people };
  const kept: Look[] = [];
  for (const look of looks) {
    let best: { look: Look; d: number } | undefined;
    if (!look.named) {
      for (const other of kept) {
        const d = distance(look.mean, other.mean);
        if (d <= SAME && (!best || d < best.d) && mayBeOne(look, other)) best = { look: other, d };
      }
    }
    if (!best) {
      kept.push(look);
      continue;
    }
    const into = best.look;
    people[look.id] = { ...people[look.id], at: now, into: into.id };
    const total = into.count + look.count;
    for (let i = 0; i < LENGTH; i++) into.mean[i] = (into.mean[i]! * into.count + look.mean[i]! * look.count) / total;
    into.count = total;
    for (const p of look.photos) into.photos.add(p);
    for (const n of look.not) into.not.add(n);
  }
  return kept.length === looks.length ? doc : { ...doc, people };
}

export interface Suggestion { from: string; to: string; confidence: number }

/** Unnamed groups that look somewhat like somebody with a name, most alike first. */
export function suggestionsFor(doc: PeopleDocument): Suggestion[] {
  const looks = [...looksOf(doc).values()];
  const named = looks.filter((l) => l.named);
  return looks
    .flatMap((look): Suggestion[] => {
      if (look.named) return [];
      let best: { id: string; d: number } | undefined;
      for (const other of named) {
        const d = distance(look.mean, other.mean);
        if (d <= MAYBE && (!best || d < best.d) && mayBeOne(look, other)) best = { id: other.id, d };
      }
      // 100% for an identical face, 50% at the most different one still asked about.
      return best ? [{ from: look.id, to: best.id, confidence: 1 - best.d / MAYBE / 2 }] : [];
    })
    .sort((a, b) => b.confidence - a.confidence);
}
