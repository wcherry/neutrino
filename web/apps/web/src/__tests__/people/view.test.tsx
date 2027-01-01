import { describe, expect, it } from 'vitest';
import type { PhotoResponse } from '@neutrino/api-photos';
import { cropStyle } from '@/app/(apps)/photos/FaceCrop';
import type { PeopleDocument } from '@/lib/people/document';
import { isPasserBy, oftenSeenWith, photosWith, timeline, viewPeople } from '@/lib/people/view';

const photo = (n: number, captureDate: string | null = null) =>
  ({ id: `p${n}`, fileId: `f${n}`, captureDate, createdAt: '2026-03-05T12:00:00Z' }) as PhotoResponse;
const at = (person: string, size = 0.1) => ({ id: `${person}${Math.random()}`, box: { x: 0, y: 0, w: size, h: size }, score: 1, person });
const inPhoto = (...faces: ReturnType<typeof at>[]) => ({ at: 1, finder: 1, bytes: 1, ratio: 1, faces });

const doc: PeopleDocument = {
  v: 1,
  people: { ann: { at: 1, name: 'Ann' }, ben: { at: 1 }, benToo: { at: 1, into: 'ben' }, cat: { at: 1 }, dan: { at: 1, name: 'Dan' } },
  photos: {
    f1: inPhoto(at('ann'), at('ben')),
    f2: inPhoto(at('ann', 0.4), at('benToo'), at('cat')),
    f3: inPhoto(at('ben')),
    locked: inPhoto(at('dan')),
  },
};
const library = [photo(1, '2024-01-10T12:00:00Z'), photo(2, '2023-12-31T12:00:00Z'), photo(3)];
const people = viewPeople(doc, library);
const [ann, ben, cat] = people as [typeof people[0], typeof people[0], typeof people[0]];

describe('the people on screen', () => {
  it('are those in the library, merged ones as one, named first and best portrait first', () => {
    expect(people.map((p) => [p.id, p.photos.length])).toEqual([['ann', 2], ['ben', 3], ['cat', 1]]);
    expect(ann.faces[0]!.box.w).toBe(0.4);
    expect(people.filter(isPasserBy)).toEqual([cat]);
  });

  it('are listed with who they are often seen with, and by month', () => {
    expect(oftenSeenWith(ann, people)).toEqual([{ person: ben, photos: 2 }]);
    expect(timeline(ben).map((m) => [m.month, m.photos.map((p) => p.id)])).toEqual([
      ['2023-12', ['p2']], ['2024-01', ['p1']], ['2026-03', ['p3']],
    ]);
  });

  it('narrow the library to photos with all of some people and none of others', () => {
    const ids = (include: string[], exclude: string[]) => photosWith(people, include, exclude, library).map((p) => p.id);
    expect(ids(['ann', 'ben'], [])).toEqual(['p1', 'p2']);
    expect(ids(['ben'], ['cat'])).toEqual(['p1', 'p3']);
    expect(ids([], ['ann'])).toEqual(['p3']);
    expect(ids(['gone'], [])).toEqual([]);
  });
});

describe('cutting a face out of its photo', () => {
  /** Where on the picture the middle of the window is, and how much of its height shows. */
  function window(box: { x: number; y: number; w: number; h: number }, ratio: number) {
    const s = cropStyle({ box, ratio });
    const n = (v: unknown) => parseFloat(String(v)) / 100;
    expect(n(s.width) / n(s.height)).toBeCloseTo(ratio);
    return { x: (0.5 - n(s.left)) / n(s.width), y: (0.5 - n(s.top)) / n(s.height), shown: 1 / n(s.height) };
  }
  it('centres on the face with room around it', () => {
    const w = window({ x: 0.45, y: 0.4, w: 0.1, h: 0.2 }, 2);
    expect(w.x).toBeCloseTo(0.5);
    expect(w.y).toBeCloseTo(0.5);
    expect(w.shown).toBeCloseTo(0.3);
  });
  it('stays inside the picture', () => {
    const w = window({ x: 0, y: 0, w: 0.2, h: 0.2 }, 1);
    expect(w.x).toBeCloseTo(0.15);
    expect(window({ x: 0.1, y: 0.1, w: 0.9, h: 0.9 }, 0.5).shown).toBeLessThanOrEqual(0.5);
  });
});
