/** The document as the screens show it: only the photos in the library, and who is in them. */
import type { PhotoResponse } from '@neutrino/api-photos';
import { resolvePerson, type FaceBox, type PeopleDocument } from './document';

export interface FaceView { id: string; photo: PhotoResponse; ratio: number; box: FaceBox; score: number; person?: string }
export interface PersonView { id: string; name?: string; album: boolean; faces: FaceView[]; photos: PhotoResponse[] }

/**
 * Everybody with a face in one of `library`'s photos, most photographed first. A locked, trashed or
 * deleted photo is not in the library, so nobody is shown for being in one.
 */
export function viewPeople(doc: PeopleDocument, library: PhotoResponse[]): PersonView[] {
  const people = new Map<string, PersonView>();
  for (const photo of library) {
    for (const face of facesIn(doc, photo)) {
      if (!face.person) continue;
      let person = people.get(face.person);
      if (!person) {
        const { name, album } = doc.people[face.person] ?? {};
        person = { id: face.person, name, album: !!album, faces: [], photos: [] };
        people.set(face.person, person);
      }
      person.faces.push(face);
      if (person.photos.at(-1) !== photo) person.photos.push(photo);
    }
  }
  for (const person of people.values()) person.faces.sort((a, b) => clarity(b) - clarity(a));
  return [...people.values()].sort((a, b) =>
    Number(!!b.name) - Number(!!a.name) || b.photos.length - a.photos.length || (a.id < b.id ? -1 : 1));
}

/** A large, certain face makes the best portrait. */
const clarity = (f: FaceView) => f.box.w * f.box.h * f.score;

export function facesIn(doc: PeopleDocument, photo: PhotoResponse): FaceView[] {
  const known = doc.photos[photo.fileId];
  return (known?.faces ?? []).map((f) => ({
    id: f.id, photo, ratio: known!.ratio, box: f.box, score: f.score, person: f.person && resolvePerson(doc, f.person),
  }));
}

/** Somebody seen once and never named is most often a passer-by. */
export const isPasserBy = (p: PersonView) => !p.name && p.photos.length < 2;

export interface TimelineMonth { month: string; label: string; photos: PhotoResponse[] }

/** A person's photos by month, oldest first. */
export function timeline(person: PersonView): TimelineMonth[] {
  const dated = person.photos
    .map((photo) => ({ photo, date: new Date(photo.captureDate ?? photo.createdAt) }))
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  const months: TimelineMonth[] = [];
  for (const { photo, date } of dated) {
    const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    if (months.at(-1)?.month !== month) {
      months.push({ month, label: date.toLocaleDateString(undefined, { year: 'numeric', month: 'long' }), photos: [] });
    }
    months.at(-1)!.photos.push(photo);
  }
  return months;
}

/** Who else is in at least two of this person's photos, most often first. */
export function oftenSeenWith(person: PersonView, everybody: PersonView[]): { person: PersonView; photos: number }[] {
  const mine = new Set(person.photos);
  return everybody
    .filter((p) => p.id !== person.id)
    .map((p) => ({ person: p, photos: p.photos.filter((photo) => mine.has(photo)).length }))
    .filter((p) => p.photos >= 2)
    .sort((a, b) => b.photos - a.photos)
    .slice(0, 5);
}

/** The photos that have everybody in `include` and nobody in `exclude`. */
export function photosWith(everybody: PersonView[], include: string[], exclude: string[], all: PhotoResponse[]): PhotoResponse[] {
  const of = (id: string) => new Set(everybody.find((p) => p.id === id)?.photos ?? []);
  const wanted = include.map(of);
  const unwanted = exclude.map(of);
  return all.filter((p) => wanted.every((s) => s.has(p)) && !unwanted.some((s) => s.has(p)));
}
