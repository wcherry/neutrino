'use client';

import { useRef, useState, useCallback } from 'react';
import type { CellProps } from '../types';
import { alphaToNum, numToAlpha } from '../utils';
import { useCommands } from '@neutrino/commands';

/**
 * What undo is made of, while a spreadsheet is open. It is kept in the live document
 * (`live/liveWorkbook.ts`), which knows what this window changed and where that is now.
 */
export interface UndoSource {
    /** The next change is a step of its own. */
    mark: () => void;
    undo: () => void;
    redo: () => void;
    forget: () => void;
}

export function useHistory({
    dataRef,
    sourceRef,
    setCurrentCell,
    setSelectionAnchor,
    setSelectionActive,
}: {
    dataRef: React.MutableRefObject<Map<string, CellProps>>;
    sourceRef: React.MutableRefObject<UndoSource | null>;
    setCurrentCell: React.Dispatch<React.SetStateAction<CellProps | undefined>>;
    setSelectionAnchor: React.Dispatch<React.SetStateAction<string | undefined>>;
    setSelectionActive: React.Dispatch<React.SetStateAction<string | undefined>>;
}) {
    const snapshotBeforeEditRef = useRef<Map<string, CellProps> | null>(null);
    const [historyLen, setLength] = useState({ undo: 0, redo: 0 });
    const historyLenRef = useRef(historyLen);
    const setHistoryLen = useCallback((next: { undo: number; redo: number }) => {
        const { undo, redo } = historyLenRef.current;
        if (undo === next.undo && redo === next.redo) return;
        historyLenRef.current = next;
        setLength(next);
    }, []);
    // The last edit Redo can perform again on the current selection once there is
    // nothing left to redo, as Excel's Redo (Repeat) does: insert a row above,
    // then select another cell and Redo inserts another. Set by the edits that
    // make sense to repeat; any other edit clears it, since repeating an insert
    // after typing into a cell would be a surprise.
    const repeatRef = useRef<(() => void) | null>(null);
    const [canRepeat, setCanRepeat] = useState(false);
    const setRepeatable = useCallback((run: (() => void) | null) => {
        repeatRef.current = run;
        setCanRepeat(run !== null);
    }, []);

    // Clears selection UI state and the pre-edit snapshot. Called by undo, redo,
    // and sheet switches so the editor never shows stale cell state.
    const clearSelectionState = useCallback(() => {
        setCurrentCell(undefined);
        setSelectionAnchor(undefined);
        setSelectionActive(undefined);
        snapshotBeforeEditRef.current = null;
    }, [setCurrentCell, setSelectionAnchor, setSelectionActive]);

    /** Call with an edit, just before or after `setData`: it can be undone. */
    const markUndo = useCallback(() => {
        setRepeatable(null);
        sourceRef.current?.mark();
    }, [setRepeatable, sourceRef]);

    const undo = useCallback(() => {
        if (historyLenRef.current.undo === 0) return;
        sourceRef.current?.undo();
        clearSelectionState();
    }, [sourceRef, clearSelectionState]);

    const redo = useCallback(() => {
        if (historyLenRef.current.redo === 0) {
            // Repeating marks its own step, which clears the repeat; restore it
            // so Redo keeps repeating, as it does in Excel.
            const repeat = repeatRef.current;
            if (repeat) {
                repeat();
                setRepeatable(repeat);
            }
            return;
        }
        sourceRef.current?.redo();
        clearSelectionState();
    }, [sourceRef, clearSelectionState, setRepeatable]);

    // Clears the history AND the selection — used when switching/deleting sheets
    // so undo history doesn't bleed across sheet boundaries.
    const resetHistoryAndSelection = useCallback(() => {
        clearSelectionState();
        sourceRef.current?.forget();
        setRepeatable(null);
    }, [clearSelectionState, sourceRef, setRepeatable]);

    // Selects the full extent of populated cells (A1 through the bottom-right
    // occupied cell). Extracted so it can be called both from the Ctrl/Cmd+A
    // keyboard shortcut below and from callers such as the hamburger menu.
    const selectAll = useCallback(() => {
        const cells = dataRef.current;
        if (cells.size === 0) return;
        let maxCol = 0, maxRow = 0;
        for (const id of cells.keys()) {
            const m = id.match(/^([A-Z]+)(\d+)$/);
            if (!m) continue;
            const c = alphaToNum(m[1]), r = parseInt(m[2]);
            if (c > maxCol) maxCol = c;
            if (r > maxRow) maxRow = r;
        }
        if (maxCol === 0 || maxRow === 0) return;
        setSelectionAnchor('A1');
        setSelectionActive(`${numToAlpha(maxCol)}${maxRow}`);
    }, [dataRef, setSelectionAnchor, setSelectionActive]);

    // Not while typing (the catalog says so): a text field keeps its own undo and select-all.
    useCommands({
        'sheets.undo': () => undo(),
        'sheets.redo': () => redo(),
        'sheets.selectAll': () => selectAll(),
    });

    return {
        snapshotBeforeEditRef,
        historyLen,
        setHistoryLen,
        canRepeat,
        setRepeatable,
        markUndo,
        undo,
        redo,
        selectAll,
        resetHistoryAndSelection,
    };
}
