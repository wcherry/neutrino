'use client';

import { useRef, useState, useCallback } from 'react';
import type { TableRegion } from '../types';
import type { SheetPart } from './useSheets';

// Standard 2D rectangle-overlap test (bounds are 1-based, inclusive).
function regionsOverlap(a: TableRegion, b: TableRegion): boolean {
    return !(a.maxC < b.minC || b.maxC < a.minC || a.maxR < b.minR || b.maxR < a.minR);
}

export function useTableRegions() {
    const sheetsTableRegionsRef = useRef<TableRegion[][]>([[]]);

    const [tableRegions, setTableRegions] = useState<TableRegion[]>([]);
    const tableRegionsRef = useRef<TableRegion[]>([]);

    const updateTableRegions = useCallback((regions: TableRegion[]) => {
        tableRegionsRef.current = regions;
        setTableRegions(regions);
    }, []);

    // Drops any existing region whose bounds overlap the new one, then appends
    // it. Intentionally simple replace-on-overlap — not real region-merge
    // semantics.
    const registerRegion = useCallback((region: TableRegion) => {
        const next = tableRegionsRef.current.filter(r => !regionsOverlap(r, region));
        next.push(region);
        updateTableRegions(next);
    }, [updateTableRegions]);

    // Pure removal (no add-back), used e.g. by the "Blank" table style to
    // clear table-region tracking for a selection without registering a new
    // region in its place.
    const removeOverlapping = useCallback((bounds: { minR: number; maxR: number; minC: number; maxC: number }) => {
        const probe: TableRegion = { id: '__probe__', styleId: '', ...bounds };
        const next = tableRegionsRef.current.filter(r => !regionsOverlap(r, probe));
        updateTableRegions(next);
    }, [updateTableRegions]);

    const part: SheetPart<TableRegion[]> = {
        all: sheetsTableRegionsRef, current: tableRegionsRef, value: tableRegions, set: setTableRegions, blank: () => [],
    };
    return {
        part,
        tableRegions,
        tableRegionsRef,
        updateTableRegions,
        registerRegion,
        removeOverlapping,
    };
}
