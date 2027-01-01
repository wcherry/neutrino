'use client';

import { useRef, useState, useLayoutEffect, useCallback, useMemo } from 'react';
import type { CellProps } from '../types';
import { refreshAcrossSheets } from '../recalculate';
import { newSheetId } from '../live/liveWorkbook';

/**
 * Something every tab has its own of: its cells, its column widths, its charts. `value` is the one on
 * screen, `current` the same for code that runs between renders, and `all` everyone's, by tab, where
 * that of the tab on screen is only up to date after `flushActiveSheet`.
 */
export interface SheetPart<T> {
    all: React.MutableRefObject<T[]>;
    current: React.MutableRefObject<T>;
    value: T;
    set: React.Dispatch<React.SetStateAction<T>>;
    blank: () => T;
}

/** A tab, and its value of every part, in the order of `parts`. */
export interface SheetTab { id: string; name: string; color: string | null; values: readonly unknown[] }

export function useSheets({
    cells,
    parts: otherParts,
    activeSheetIndexRef,
    resetHistoryAndSelection,
}: {
    cells: SheetPart<Map<string, CellProps>>;
    parts: SheetPart<any>[];
    activeSheetIndexRef: React.MutableRefObject<number>;
    resetHistoryAndSelection: () => void;
}) {
    // The parts are the same ones on every render; only their `value` changes.
    const parts: SheetPart<any>[] = [cells, ...otherParts];
    const partsRef = useRef(parts);
    partsRef.current = parts;
    const sheetsDataRef = cells.all;

    /** Tabs move and come and go under others' hands; an id says which is which. */
    const sheetIdsRef = useRef<string[]>(['s1']);
    const [sheetNames, setSheetNames] = useState<string[]>(['Sheet 1']);
    const sheetNamesRef = useRef<string[]>(['Sheet 1']);
    const [sheetColors, setSheetColors] = useState<(string | null)[]>([null]);
    const sheetColorsRef = useRef<(string | null)[]>([null]);
    const [activeSheetIndex, setActiveSheetIndex] = useState(0);

    useLayoutEffect(() => { sheetNamesRef.current = sheetNames; }, [sheetNames]);
    useLayoutEffect(() => { sheetColorsRef.current = sheetColors; }, [sheetColors]);
    const shownRef = useRef<unknown[]>([]);
    useLayoutEffect(() => {
        // Another tab is about to be shown, and `current` is that one's already.
        if (activeSheetIndex !== activeSheetIndexRef.current) return;
        partsRef.current.forEach((part, k) => {
            if (shownRef.current[k] !== part.value) part.current.current = part.value;
            shownRef.current[k] = part.value;
        });
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeSheetIndex, ...parts.map(p => p.value)]);

    // Syncs the tab on screen back into the per-tab arrays. Must be called before reading from them.
    const flushActiveSheet = useCallback(() => {
        for (const { all, current } of partsRef.current) all.current[activeSheetIndexRef.current] = current.current;
    }, [activeSheetIndexRef]);

    /** Bring tab `index` on screen, from the arrays. */
    const show = useCallback((index: number) => {
        activeSheetIndexRef.current = index;
        setActiveSheetIndex(index);
        for (const { all, current, set, blank } of partsRef.current) {
            const value = all.current[index] ??= blank();
            current.current = value;
            set(value);
        }
    }, [activeSheetIndexRef]);

    const label = useCallback((names: string[], colors: (string | null)[]) => {
        sheetNamesRef.current = names;
        sheetColorsRef.current = colors;
        setSheetNames(names);
        setSheetColors(colors);
    }, []);

    const switchSheet = useCallback((newIndex: number) => {
        flushActiveSheet();
        // The sheet about to be shown may read the one just edited.
        sheetsDataRef.current = refreshAcrossSheets(sheetsDataRef.current, sheetNamesRef.current);
        show(newIndex);
        resetHistoryAndSelection();
    }, [flushActiveSheet, sheetsDataRef, show, resetHistoryAndSelection]);

    /** Adds a tab at the end and shows it. `values` are its own of the first few parts. */
    const append = useCallback((name: string, color: string | null, values: unknown[]) => {
        flushActiveSheet();
        partsRef.current.forEach(({ all, blank }, k) => all.current.push(values[k] ?? blank()));
        sheetIdsRef.current = [...sheetIdsRef.current, newSheetId()];
        label([...sheetNamesRef.current, name], [...sheetColorsRef.current, color]);
        switchSheet(sheetIdsRef.current.length - 1);
    }, [flushActiveSheet, label, switchSheet]);

    const addSheet = useCallback(() => append(`Sheet ${sheetIdsRef.current.length + 1}`, null, []), [append]);
    const addSheetWithData = useCallback((name: string, data: Map<string, CellProps>) => append(name, null, [new Map(data)]), [append]);
    const duplicateSheet = useCallback((index: number) => {
        flushActiveSheet();
        append(`${sheetNamesRef.current[index]} (copy)`, sheetColorsRef.current[index] ?? null,
            partsRef.current.map(({ all }) => all.current[index]));
    }, [append, flushActiveSheet]);

    const commitRename = useCallback((index: number, value: string) => {
        label(sheetNamesRef.current.map((n, i) => (i === index ? value.trim() || n : n)), sheetColorsRef.current);
    }, [label]);

    /** Shows `next` in place of the tabs there are, which keep their own values where they stay. */
    const arrange = useCallback((next: SheetTab[]) => {
        flushActiveSheet();
        const ids = sheetIdsRef.current;
        const active = ids[activeSheetIndexRef.current];
        partsRef.current.forEach(({ all }, k) => {
            const old = all.current;
            all.current = next.map(tab => (ids.includes(tab.id) ? old[ids.indexOf(tab.id)] : tab.values[k]));
        });
        sheetIdsRef.current = next.map(tab => tab.id);
        label(next.map(tab => tab.name), next.map(tab => tab.color));
        const index = sheetIdsRef.current.indexOf(active);
        if (index >= 0) {
            activeSheetIndexRef.current = index;
            setActiveSheetIndex(index);
            return;
        }
        show(Math.min(activeSheetIndexRef.current, next.length - 1));
        resetHistoryAndSelection();
    }, [activeSheetIndexRef, flushActiveSheet, label, show, resetHistoryAndSelection]);

    const tabs = useCallback((): SheetTab[] => sheetIdsRef.current.map((id, i) => ({
        id, name: sheetNamesRef.current[i], color: sheetColorsRef.current[i] ?? null, values: [],
    })), []);

    const deleteSheet = useCallback((index: number) => {
        if (sheetIdsRef.current.length <= 1) return;
        // Leaves the tab before the deleted one on screen.
        if (activeSheetIndexRef.current === index && index > 0) switchSheet(index - 1);
        arrange(tabs().filter((_, i) => i !== index));
    }, [activeSheetIndexRef, arrange, switchSheet, tabs]);

    const moveSheet = useCallback((index: number, direction: 'left' | 'right') => {
        const target = direction === 'left' ? index - 1 : index + 1;
        const next = tabs();
        if (target < 0 || target >= next.length) return;
        [next[index], next[target]] = [next[target], next[index]];
        arrange(next);
    }, [arrange, tabs]);

    /** Other tabs altogether. Without an id each is a new one. */
    const replaceTabs = useCallback((next: (Omit<SheetTab, 'id'> & { id?: string })[]) => {
        if (next.length === 0) return;
        const index = Math.min(activeSheetIndexRef.current, next.length - 1);
        partsRef.current.forEach(({ all, blank }, k) => { all.current = next.map(tab => tab.values[k] ?? blank()); });
        sheetIdsRef.current = next.map(tab => tab.id ?? newSheetId());
        label(next.map(tab => tab.name), next.map(tab => tab.color));
        show(index);
    }, [activeSheetIndexRef, label, show]);

    const replaceAllSheets = useCallback((newSheets: { name: string; data: Map<string, CellProps> }[]) => {
        if (newSheets.length === 0) return;
        activeSheetIndexRef.current = 0;
        replaceTabs(newSheets.map(s => ({ name: s.name, color: null, values: [new Map(s.data)] })));
        resetHistoryAndSelection();
    }, [activeSheetIndexRef, replaceTabs, resetHistoryAndSelection]);

    return useMemo(() => ({
        sheetsDataRef,
        sheetIdsRef,
        sheetNames,
        sheetNamesRef,
        sheetColors,
        setSheetColors,
        sheetColorsRef,
        activeSheetIndex,
        activeSheetIndexRef,
        flushActiveSheet,
        switchSheet,
        addSheet,
        addSheetWithData,
        replaceAllSheets,
        replaceTabs,
        arrange,
        commitRename,
        deleteSheet,
        duplicateSheet,
        moveSheet,
    }), [sheetsDataRef, sheetNames, sheetColors, activeSheetIndex, activeSheetIndexRef, flushActiveSheet, switchSheet, addSheet,
        addSheetWithData, replaceAllSheets, replaceTabs, arrange, commitRename, deleteSheet, duplicateSheet, moveSheet]);
}
