import { beforeAll, describe, expect, it } from 'vitest';
import { homeRows, instant, memories, monthOf, ofFile, ofPhoto, originalOf, timeline, visible, type PhotoDto } from '../model';

beforeAll(() => { process.env.TZ = 'America/Los_Angeles'; });

const photo = (id: string, taken: string | null, more: Partial<PhotoDto> = {}) => ofPhoto({ id, fileId: `f-${id}`, fileName: `${id}.jpg`, mimeType: 'image/jpeg', captureDate: taken, createdAt: '2026-01-01T00:00:00Z', ...more });
const ids = (items: { id: string }[]) => items.map((i) => i.id);
const pair = { motionPhoto: { subtype: 'live_photo_apple', contentIdentifier: 'ABC' } };

describe('the timeline', () => {
  it('hides the clips of Live Photos and nothing else', () => {
    const shown = visible([
      photo('still', null, { metadata: { device: { liveVideoFileID: 'f-clip' } } }), photo('clip', null, { mimeType: 'video/quicktime' }),
      photo('s2', null, { metadata: pair }), photo('c2', null, { mimeType: 'video/quicktime', metadata: pair }), photo('holiday', null, { mimeType: 'video/mp4' }),
    ]);
    expect(new Set(ids(shown))).toEqual(new Set(['still', 's2', 'holiday']));
    expect(shown.find((i) => i.id === 'still')!.moves).toBe(true);
  });

  it('is newest first, and goes by arrival for one with no date', () => {
    expect(ids(visible([photo('old', '2020-01-01T00:00:00Z'), photo('undated', null), photo('new', '2026-05-01T00:00:00Z')]))).toEqual(['new', 'undated', 'old']);
  });

  it('finds every photo’s month, by the TV’s clock', () => {
    const photos = [photo('a', '2026-05-02T12:00:00Z'), photo('b', '2026-05-01T12:00:00Z', { mimeType: 'video/mp4' }), photo('c', '2026-04-01T02:00:00Z'), photo('d', '2025-12-10T12:00:00Z'), photo('e', '2025-12-09T12:00:00Z')];
    const t = timeline(photos, new Date('2026-06-01T12:00:00Z'));
    expect(t.months.map((m) => [m.key, m.title, m.subtitle, m.start, m.count])).toEqual([
      ['2026-05', 'May', '1 photo · 1 video', 0, 2], ['2026-03', 'March', '1 photo', 2, 1], ['2025-12', 'December 2025', '2 photos', 3, 2],
    ]);
    expect(photos.map((_, i) => monthOf(t, i))).toEqual([0, 0, 1, 2, 2]);
    expect(timeline([]).months).toEqual([]);
  });
});

describe('on this day', () => {
  const on = (today: string, ...taken: (string | null)[]) => memories(taken.map((t) => photo(t ?? 'undated', t, { createdAt: '2018-12-26T20:00:00Z' })), new Date(`${today}T12:00:00`));

  it('goes by the TV’s own clock', () => {
    // 02:00 UTC on the 27th is still the 26th here.
    const found = on('2026-12-26', '2026-12-26T20:00:00Z', '2019-12-27T02:00:00Z', '2018-12-26T20:00:00Z', '2017-12-28T20:00:00Z', null)!;
    expect(ids(found.photos)).toEqual(['2019-12-27T02:00:00Z', '2018-12-26T20:00:00Z']);
    expect(found.exact).toBe(true);
  });

  it('fills in from the days around it, across the new year', () => {
    const found = on('2027-01-01', '2026-12-30T20:00:00Z', '2025-12-30T20:00:00Z', '2020-01-04T20:00:00Z', '2020-01-05T20:00:00Z')!;
    expect(ids(found.photos)).toEqual(['2025-12-30T20:00:00Z', '2020-01-04T20:00:00Z']);
    expect(found.exact).toBe(false);
  });

  it('knows a leap day, and nothing at all', () => {
    expect(on('2028-02-29', '2024-02-29T20:00:00Z')!.exact).toBe(true);
    expect(on('2027-03-01', '2024-02-29T20:00:00Z')?.exact).toBe(false);
    expect(on('2026-12-26', '2019-07-01T20:00:00Z', null)).toBeNull();
  });
});

describe('home', () => {
  it('has the rows there is something for, and no year crowds out another', () => {
    const today = new Date('2026-12-26T20:00:00Z');
    const busy = Array.from({ length: 50 }, (_, i) => photo(`n${i}`, '2024-12-26T20:00:00Z'));
    const rows = homeRows(timeline(visible([...busy, photo('older', '2019-12-26T20:00:00Z', { isStarred: true })]), today), today);
    expect(rows.map((r) => [r.key, r.photos.length, r.shown.length, r.more])).toEqual([['memories', 51, 11, false], ['recent', 51, 40, true], ['favorites', 1, 1, false]]);
    expect(rows[0].captions!.at(-1)).toBe('2019');
    expect(homeRows(timeline([photo('x', null)]), today).map((r) => r.key)).toEqual(['recent']);
  });
});

it('reads dates with and without a zone as UTC, and preview names', () => {
  expect(['2026-01-02T03:04:05', '2026-01-02T03:04:05Z', '2026-01-02 03:04:05', '2026-01-02T04:04:05+01:00'].map(instant)).toEqual(Array(4).fill(Date.UTC(2026, 0, 2, 3, 4, 5)));
  expect([instant('soon'), instant(null)]).toEqual([null, null]);
  expect(['abc.preview.jpg', 'holiday.jpg', 'a.b.preview.jpg'].map(originalOf)).toEqual(['abc', null, null]);
  expect(ofFile({ id: 'f', name: 'a.png' })).toMatchObject({ id: 'drive:f', fileId: 'f', taken: null });
});
