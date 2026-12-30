/**
 * `useTableRegions`: which cells of the tab on screen are styled as a table. A region put over
 * another replaces it. That regions follow their tab is in `useSheets.test.ts`.
 */

import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useTableRegions } from '../../app/(apps)/sheets/editor/hooks/useTableRegions';
import type { TableRegion } from '../../app/(apps)/sheets/editor/types';

function region(id: string, minR: number, maxR: number, minC: number, maxC: number, styleId = 'blue-banded'): TableRegion {
    return { id, styleId, minR, maxR, minC, maxC };
}

const setup = () => renderHook(() => useTableRegions());

describe('useTableRegions', () => {
    it('starts with an empty tableRegions array', () => {
        const { result } = setup();
        expect(result.current.tableRegions).toEqual([]);
    });

    it('registerRegion adds a new region', () => {
        const { result } = setup();
        act(() => result.current.registerRegion(region('t1', 1, 4, 1, 2)));
        expect(result.current.tableRegions).toEqual([region('t1', 1, 4, 1, 2)]);
    });

    it('registerRegion replaces an existing region whose bounds overlap the new one', () => {
        const { result } = setup();
        act(() => result.current.registerRegion(region('t1', 1, 3, 1, 2))); // A1:B3
        act(() => result.current.registerRegion(region('t2', 2, 4, 1, 2))); // A2:B4 — overlaps rows 2-3

        expect(result.current.tableRegions).toEqual([region('t2', 2, 4, 1, 2)]);
    });

    it('registerRegion keeps non-overlapping regions alongside a newly-registered one', () => {
        const { result } = setup();
        act(() => result.current.registerRegion(region('t1', 1, 3, 1, 2)));  // A1:B3
        act(() => result.current.registerRegion(region('t2', 10, 12, 1, 2))); // A10:B12, no overlap with t1

        expect(result.current.tableRegions).toEqual([
            region('t1', 1, 3, 1, 2),
            region('t2', 10, 12, 1, 2),
        ]);
    });

    it('registerRegion treats non-intersecting rectangles on the same rows but different columns as non-overlapping', () => {
        const { result } = setup();
        act(() => result.current.registerRegion(region('t1', 1, 3, 1, 2))); // A1:B3
        act(() => result.current.registerRegion(region('t2', 1, 3, 5, 6))); // E1:F3, same rows, disjoint cols

        expect(result.current.tableRegions).toHaveLength(2);
        expect(result.current.tableRegions.map(r => r.id).sort()).toEqual(['t1', 't2']);
    });

    it('updateTableRegions sets state and ref directly (bypassing registerRegion)', () => {
        const { result } = setup();
        const regions = [region('t1', 1, 2, 1, 2)];
        act(() => result.current.updateTableRegions(regions));
        expect(result.current.tableRegions).toEqual(regions);
        expect(result.current.tableRegionsRef.current).toEqual(regions);
    });

    describe('removeOverlapping', () => {
        it('removes a region whose bounds overlap the given bounds', () => {
            const { result } = setup();
            act(() => result.current.registerRegion(region('t1', 1, 3, 1, 2))); // A1:B3

            act(() => result.current.removeOverlapping({ minR: 2, maxR: 4, minC: 1, maxC: 2 })); // overlaps rows 2-3

            expect(result.current.tableRegions).toEqual([]);
        });

        it('leaves non-overlapping regions untouched', () => {
            const { result } = setup();
            act(() => result.current.registerRegion(region('t1', 1, 3, 1, 2)));   // A1:B3
            act(() => result.current.registerRegion(region('t2', 10, 12, 1, 2))); // A10:B12 — flushed via separate registerRegion since it doesn't overlap t1

            // Remove only the region overlapping rows 1-3.
            act(() => result.current.removeOverlapping({ minR: 1, maxR: 3, minC: 1, maxC: 2 }));

            expect(result.current.tableRegions).toEqual([region('t2', 10, 12, 1, 2)]);
        });

        it('is a no-op on the regions array when nothing overlaps', () => {
            const { result } = setup();
            act(() => result.current.registerRegion(region('t1', 1, 3, 1, 2))); // A1:B3

            act(() => result.current.removeOverlapping({ minR: 10, maxR: 12, minC: 1, maxC: 2 })); // no overlap

            expect(result.current.tableRegions).toEqual([region('t1', 1, 3, 1, 2)]);
        });

        it('does not add any new region — pure removal', () => {
            const { result } = setup();
            act(() => result.current.registerRegion(region('t1', 1, 3, 1, 2)));

            act(() => result.current.removeOverlapping({ minR: 1, maxR: 3, minC: 1, maxC: 2 }));

            expect(result.current.tableRegions).toHaveLength(0);
        });
    });
});
