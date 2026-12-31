'use client';

import { useRef, useState, useCallback } from 'react';
import type { ChartDef } from './chartTypes';
import type { SheetPart } from '../hooks/useSheets';

export function useCharts() {
    // Per-sheet charts arrays, mirroring the sheets pattern from useSheets.
    // Initialised with one empty array for Sheet 1.
    const sheetsChartsRef = useRef<ChartDef[][]>([[]]);

    const [charts, setCharts] = useState<ChartDef[]>([]);
    const chartsRef = useRef<ChartDef[]>([]);

    const addChart = useCallback((def: ChartDef) => {
        chartsRef.current = [...chartsRef.current, def];
        setCharts(chartsRef.current);
    }, []);

    const removeChart = useCallback((id: string) => {
        chartsRef.current = chartsRef.current.filter(c => c.id !== id);
        setCharts(chartsRef.current);
    }, []);

    const updateChart = useCallback((id: string, patch: Partial<ChartDef>) => {
        chartsRef.current = chartsRef.current.map(c => c.id === id ? { ...c, ...patch } : c);
        setCharts(chartsRef.current);
    }, []);

    const part: SheetPart<ChartDef[]> = { all: sheetsChartsRef, current: chartsRef, value: charts, set: setCharts, blank: () => [] };
    return { charts, chartsRef, setCharts, addChart, removeChart, updateChart, part };
}
