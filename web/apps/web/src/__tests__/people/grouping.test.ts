import { beforeEach, describe, expect, it } from 'vitest';
import { emptyDocument, mergeDocuments, parseDocument, resolvePerson, serializeDocument, type PeopleDocument } from '@/lib/people/document';
import { mergePeople, rejectSuggestion, removeFace, renamePerson } from '@/lib/people/edits';
import { distance, joinGroups, looksOf, packPrint, placeFaces, SAME, suggestionsFor, unpackPrint, type FoundFace } from '@/lib/people/grouping';

/** A print that is `d` away from `base` along one axis, so distances in a test are exact. */
function print(base: number, d = 0, axis = 1): Float32Array {
  const p = new Float32Array(128);
  p[0] = base;
  p[axis] = d;
  return p;
}
const ANN = print(-0.5);
const BEN = print(0.5);
const face = (p: Float32Array, x = 0.1): FoundFace => ({ box: { x, y: 0.1, w: 0.1, h: 0.1 }, score: 0.9, print: p });

let ids = 0;
const newId = () => `id${++ids}`;
beforeEach(() => { ids = 0; });

function look(doc: PeopleDocument, fileId: string, faces: FoundFace[], now = 1, looks = looksOf(doc)) {
  return placeFaces(doc, looks, fileId, { finder: 1, bytes: 10, ratio: 1, faces }, now, newId);
}
const whose = (doc: PeopleDocument, fileId: string, i = 0) => resolvePerson(doc, doc.photos[fileId]!.faces[i]!.person!);

describe('prints', () => {
  it('survive being packed into a byte each', () => {
    const p = Float32Array.from({ length: 128 }, (_, i) => Math.sin(i * 7) * 0.45);
    expect(packPrint(p)).toHaveLength(172);
    expect(distance(p, unpackPrint(packPrint(p)))).toBeLessThan(0.02);
  });
});

describe('placing faces', () => {
  it('gives alike faces one person and different ones another', () => {
    let doc = look(emptyDocument(), 'a', [face(ANN)]);
    doc = look(doc, 'b', [face(print(-0.5, 0.3)), face(BEN, 0.6)]);
    expect(whose(doc, 'b', 0)).toBe(whose(doc, 'a'));
    expect(whose(doc, 'b', 1)).not.toBe(whose(doc, 'a'));
  });

  it('never puts one person in a picture twice, and lets the closer face have them', () => {
    let doc = look(emptyDocument(), 'a', [face(ANN)]);
    doc = look(doc, 'b', [face(print(-0.5, 0.3)), face(print(-0.5, 0.1), 0.6)]);
    expect(whose(doc, 'b', 1)).toBe(whose(doc, 'a'));
    expect(whose(doc, 'b', 0)).not.toBe(whose(doc, 'a'));
  });

  it('gives the same answer whether it kept its working or starts again', () => {
    const photos: [string, FoundFace[]][] = Array.from({ length: 30 }, (_, i) => [
      `p${i}`, [face(print(i % 2 ? 0.5 : -0.5, (i % 5) * 0.07, 1 + (i % 7)))],
    ]);
    let kept = emptyDocument();
    const looks = looksOf(kept);
    for (const [id, faces] of photos) kept = look(kept, id, faces, 1, looks);
    ids = 0;
    let fresh = emptyDocument();
    for (const [id, faces] of photos) fresh = look(fresh, id, faces);
    expect(kept).toEqual(fresh);
    expect(new Set(photos.map(([id]) => whose(kept, id))).size).toBe(2);
  });

  it('keeps who a face was when an edited picture is looked at again', () => {
    let doc = look(emptyDocument(), 'a', [face(ANN)]);
    const ann = whose(doc, 'a');
    doc = look(doc, 'b', [face(BEN)]);
    doc = mergePeople(doc, ann, whose(doc, 'b'), 2); // The user says so, whatever it looks like.
    doc = look(doc, 'b', [face(print(0.5, 0.1), 0.12)], 3);
    expect(whose(doc, 'b')).toBe(ann);
  });

  it('finds the faces the server knew, and keeps named ones it does not see', () => {
    const doc: PeopleDocument = {
      v: 1,
      people: { ann: { at: 0, name: 'Ann' }, ben: { at: 0, name: 'Ben' } },
      photos: { a: { at: 0, finder: 0, bytes: 10, ratio: 1, faces: [
        { id: 'f1', box: { x: 0.11, y: 0.1, w: 0.1, h: 0.1 }, score: 1, person: 'ann' },
        { id: 'f2', box: { x: 0.8, y: 0.8, w: 0.1, h: 0.1 }, score: 1, person: 'ben' },
        { id: 'f3', box: { x: 0.5, y: 0.8, w: 0.1, h: 0.1 }, score: 1 },
      ] } },
    };
    const next = look(doc, 'a', [face(ANN)]);
    expect(next.photos.a!.faces.map((f) => [f.id, f.person, !!f.print])).toEqual([['f1', 'ann', true], ['f2', 'ben', false]]);
    // Ann's looks are known now, so she is recognised elsewhere.
    expect(whose(look(next, 'b', [face(print(-0.5, 0.2))]), 'b')).toBe('ann');
  });
});

describe('what the user says', () => {
  it('a removed face is not put back with that person', () => {
    let doc = look(look(emptyDocument(), 'a', [face(ANN)]), 'b', [face(print(-0.5, 0.1))]);
    const ann = whose(doc, 'a');
    doc = removeFace(renamePerson(doc, ann, ' Ann ', 2), doc.photos.b!.faces[0]!.id, 3, newId);
    expect(doc.people[ann]!.name).toBe('Ann');
    expect(whose(doc, 'b')).not.toBe(ann);
    expect(whose(joinGroups(doc, 4), 'b')).not.toBe(ann);
    expect(whose(look(doc, 'b', [face(print(-0.5, 0.1))], 5), 'b')).not.toBe(ann);
    expect(suggestionsFor(doc)).toEqual([]);
  });

  it('a merge keeps whichever name there is', () => {
    let doc = look(emptyDocument(), 'a', [face(ANN), face(BEN, 0.6)]);
    const [a, b] = [whose(doc, 'a', 0), whose(doc, 'a', 1)];
    doc = mergePeople(renamePerson(doc, b, 'Ben', 2), a, b, 3);
    expect(whose(doc, 'a', 1)).toBe(a);
    expect(doc.people[a]!.name).toBe('Ben');
  });

  it('is asked about somebody who looks a little like a named person, until they say no', () => {
    let doc = look(look(emptyDocument(), 'a', [face(ANN)]), 'b', [face(print(-0.5, SAME + 0.05))]);
    const [ann, other] = [whose(doc, 'a'), whose(doc, 'b')];
    expect(suggestionsFor(doc)).toEqual([]);
    doc = renamePerson(doc, ann, 'Ann', 2);
    expect(suggestionsFor(doc)).toMatchObject([{ from: other, to: ann }]);
    expect(suggestionsFor(rejectSuggestion(doc, other, ann, 3))).toEqual([]);
  });
});

describe('joining groups', () => {
  it('joins an unnamed group to who it is, but never two people with names', () => {
    // Too far apart until a face between them moved the first group's average.
    let doc = look(look(emptyDocument(), 'a', [face(print(-0.5, 0))]), 'b', [face(print(-0.5, 0.5))]);
    doc = look(doc, 'c', [face(print(-0.5, 0.24))]);
    const [a, b] = [whose(doc, 'a'), whose(doc, 'b')];
    expect(a).not.toBe(b);
    const joined = joinGroups(renamePerson(doc, b, 'Bea', 2), 3);
    expect(whose(joined, 'a')).toBe(b);
    const both = renamePerson(renamePerson(doc, b, 'Bea', 2), a, 'Ann', 2);
    expect(joinGroups(both, 3)).toBe(both);
  });

  it('does not join two people who are in a photo together', () => {
    const doc = look(emptyDocument(), 'a', [face(ANN), face(print(-0.5, 0.1), 0.6)]);
    expect(joinGroups(doc, 2)).toBe(doc);
  });
});

describe('two devices', () => {
  it('end up with the same document whichever way round they are combined', () => {
    const start = look(look(emptyDocument(), 'a', [face(ANN)]), 'b', [face(BEN)]);
    const one = look(renamePerson(start, whose(start, 'a'), 'Ann', 5), 'c', [face(ANN)], 5);
    const two = look(renamePerson(start, whose(start, 'b'), 'Ben', 5), 'c', [face(ANN)], 5);
    const ab = mergeDocuments(one, two);
    expect(mergeDocuments(two, one)).toEqual(ab);
    expect(Object.values(ab.people).map((p) => p.name).filter(Boolean).sort()).toEqual(['Ann', 'Ben']);
  });

  it('that merged a pair in opposite directions still agree on one person', () => {
    const start = look(emptyDocument(), 'a', [face(ANN), face(BEN, 0.6)]);
    const [a, b] = [whose(start, 'a', 0), whose(start, 'a', 1)];
    const both = mergeDocuments(mergePeople(start, a, b, 5), { ...mergePeople(start, b, a, 5), people: { [b]: start.people[b]!, [a]: { at: 5, into: b } } });
    expect(whose(both, 'a', 0)).toBe(whose(both, 'a', 1));
  });
});

it('a document from a newer app is refused, not read as empty', () => {
  const doc = look(emptyDocument(), 'a', [face(ANN)]);
  expect(parseDocument(serializeDocument(doc))).toEqual(doc);
  expect(() => parseDocument(new TextEncoder().encode('{"v":2}'))).toThrow(/newer version/);
});
