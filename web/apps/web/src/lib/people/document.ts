/**
 * Who is in somebody's photos: the one document their devices share, sealed
 * (`agent_docs/faces-on-device.md`). Everything here is plain data and pure functions.
 */

/** Goes up when the finder changes enough that every photo should be looked at again. */
export const FINDER_VERSION = 1;

/** A face's place in its picture, as fractions of the picture's width and height. */
export interface FaceBox { x: number; y: number; w: number; h: number }

export interface Face {
  id: string;
  box: FaceBox;
  score: number;
  /** What the face looks like, for telling people apart. Missing until this device's finder saw it. */
  print?: string;
  /** Whose face it is. Missing for one that has not been looked at. */
  person?: string;
  /** People the user has said this is not. */
  not?: string[];
}

export interface PhotoFaces {
  /** When this last changed, in ms. The later of two devices' records wins. */
  at: number;
  /** `FINDER_VERSION` that looked at it; 0 for faces brought over from the server. */
  finder: number;
  /** The stored file's size then: an edited picture is looked at again. */
  bytes: number;
  /** Width over height. */
  ratio: number;
  faces: Face[];
}

export interface Person {
  at: number;
  name?: string;
  /** Merged into this person. */
  into?: string;
  /** Shown under Albums as well. */
  album?: true;
}

export interface PeopleDocument {
  v: 1;
  /** By Drive file id, which every picture has. A photo id is only given to registered ones. */
  photos: Record<string, PhotoFaces>;
  people: Record<string, Person>;
}

export const emptyDocument = (): PeopleDocument => ({ v: 1, photos: {}, people: {} });

export function parseDocument(bytes: Uint8Array): PeopleDocument {
  const doc = JSON.parse(new TextDecoder().decode(bytes)) as PeopleDocument;
  // Saving over one a newer version of the app wrote would lose what this one does not know of.
  if (doc.v !== 1) throw new Error('These were saved by a newer version of Neutrino');
  return doc;
}

export const serializeDocument = (doc: PeopleDocument) => new TextEncoder().encode(JSON.stringify(doc));

function newer<T extends { at: number }>(a: Record<string, T>, b: Record<string, T>): Record<string, T> {
  const out = { ...a };
  for (const [id, theirs] of Object.entries(b)) {
    const ours = out[id];
    // On a tie both devices have to pick the same one.
    if (!ours || theirs.at > ours.at || (theirs.at === ours.at && JSON.stringify(theirs) > JSON.stringify(ours))) {
      out[id] = theirs;
    }
  }
  return out;
}

/** What two devices have each done since they last agreed. */
export const mergeDocuments = (a: PeopleDocument, b: PeopleDocument): PeopleDocument => ({
  v: 1,
  photos: newer(a.photos, b.photos),
  people: newer(a.people, b.people),
});

/** The person `id` stands for now, following merges. */
export function resolvePerson(doc: PeopleDocument, id: string): string {
  const seen = new Set<string>();
  // Two devices can merge a pair in opposite directions; the smaller id then speaks for both.
  for (let at = id; ; at = doc.people[at]!.into!) {
    if (seen.has(at)) return [...seen].slice([...seen].indexOf(at)).sort()[0]!;
    seen.add(at);
    if (!doc.people[at]?.into) return at;
  }
}
