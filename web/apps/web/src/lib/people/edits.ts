/** What the user can change about the people in their photos. */
import { resolvePerson, type Face, type PeopleDocument, type Person } from './document';

function withPerson(doc: PeopleDocument, id: string, change: Partial<Person>, now: number): PeopleDocument {
  const at = resolvePerson(doc, id);
  return { ...doc, people: { ...doc.people, [at]: { ...doc.people[at], ...change, at: now } } };
}

export const renamePerson = (doc: PeopleDocument, id: string, name: string, now: number) =>
  withPerson(doc, id, { name: name.trim() || undefined }, now);

export const setPersonAlbum = (doc: PeopleDocument, id: string, album: boolean, now: number) =>
  withPerson(doc, id, { album: album || undefined }, now);

/** Everything of `from` becomes `to`'s, which takes its name if it has none of its own. */
export function mergePeople(doc: PeopleDocument, to: string, from: string, now: number): PeopleDocument {
  const a = resolvePerson(doc, to);
  const b = resolvePerson(doc, from);
  if (a === b) return doc;
  const name = doc.people[a]?.name ?? doc.people[b]?.name;
  return withPerson({ ...doc, people: { ...doc.people, [b]: { ...doc.people[b], at: now, into: a } } }, a, { name }, now);
}

function mapFaces(doc: PeopleDocument, now: number, change: (face: Face) => Face): PeopleDocument {
  const photos = { ...doc.photos };
  for (const [id, photo] of Object.entries(photos)) {
    const faces = photo.faces.map(change);
    if (faces.some((f, i) => f !== photo.faces[i])) photos[id] = { ...photo, at: now, faces };
  }
  return { ...doc, photos };
}

/** This face is somebody else's. It becomes a person of its own, to be named or merged. */
export function removeFace(doc: PeopleDocument, faceId: string, now: number, newId: () => string): PeopleDocument {
  const person = newId();
  const next = mapFaces(doc, now, (f) =>
    f.id === faceId && f.person ? { ...f, person, not: [...(f.not ?? []), resolvePerson(doc, f.person)] } : f);
  return { ...next, people: { ...next.people, [person]: { at: now } } };
}

/** None of `from`'s faces are `to`. */
export function rejectSuggestion(doc: PeopleDocument, from: string, to: string, now: number): PeopleDocument {
  return mapFaces(doc, now, (f) =>
    f.person && resolvePerson(doc, f.person) === from ? { ...f, not: [...(f.not ?? []), to] } : f);
}
