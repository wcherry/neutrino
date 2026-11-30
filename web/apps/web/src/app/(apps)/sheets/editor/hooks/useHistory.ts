'use client';

import { useRef, useState, useCallback } from 'react';
import type { CellProps } from '../types';
import { MAX_HISTORY } from '../constants';
import { alphaToNum, numToAlpha } from '../utils';
import { applyPatch, buildReversePatch } from '../cellPatch';
import type { UndoPatch } from '../cellPatch';
import { useCommands } from '@neutrino/commands';

// ── History entry types ───────────────────────────────────────────────────────
// The undo/redo stacks store either a legacy full-snapshot entry (for callers
// that haven't migrated yet) or a compact patch entry (for useCellEditing's
// per-keystroke operations).  Both cases are handled transparently by undo/redo.

// Work an edit did outside the active sheet's cells, which a snapshot cannot
// restore: a structural edit rewrites references to this sheet on other tabs.
export type HistorySideEffect = { undo: () => void; redo: () => void };

type SnapshotEntry = { kind: 'snapshot'; map: Map<string, CellProps>; sideEffect?: HistorySideEffect };
type PatchEntry    = { kind: 'patch'; patch: UndoPatch };
type HistoryEntry  = SnapshotEntry | PatchEntry;

export function useHistory({
    dataRef,
    setData,
    setCurrentCell,
    setSelectionAnchor,
    setSelectionActive,
}: {
    dataRef: React.MutableRefObject<Map<string, CellProps>>;
    setData: React.Dispatch<React.SetStateAction<Map<string, CellProps>>>;
    setCurrentCell: React.Dispatch<React.SetStateAction<CellProps | undefined>>;
    setSelectionAnchor: React.Dispatch<React.SetStateAction<string | undefined>>;
    setSelectionActive: React.Dispatch<React.SetStateAction<string | undefined>>;
}) {
    const undoStackRef = useRef<HistoryEntry[]>([]);
    const redoStackRef = useRef<HistoryEntry[]>([]);
    const snapshotBeforeEditRef = useRef<Map<string, CellProps> | null>(null);
    const [historyLen, setHistoryLen] = useState({ undo: 0, redo: 0 });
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

    // Legacy full-snapshot push — kept for callers (clipboard, context menu, etc.)
    // that already hold a cloned Map and pass it here.
    const pushToUndo = useCallback((snapshot: Map<string, CellProps>, sideEffect?: HistorySideEffect) => {
        setRepeatable(null);
        undoStackRef.current.push({ kind: 'snapshot', map: snapshot, sideEffect });
        if (undoStackRef.current.length > MAX_HISTORY) undoStackRef.current.shift();
        redoStackRef.current = [];
        setHistoryLen({ undo: undoStackRef.current.length, redo: 0 });
    }, [setRepeatable]);

    // Patch-based push — O(changedCells) instead of O(allCells).
    // The caller provides a UndoPatch with before/after values for only the
    // cells that were modified; undo restores `before`, redo re-applies `after`.
    const pushPatchToUndo = useCallback((patch: UndoPatch) => {
        setRepeatable(null);
        undoStackRef.current.push({ kind: 'patch', patch });
        if (undoStackRef.current.length > MAX_HISTORY) undoStackRef.current.shift();
        redoStackRef.current = [];
        setHistoryLen({ undo: undoStackRef.current.length, redo: 0 });
    }, [setRepeatable]);

    // Helper: convert the current live data into a HistoryEntry for the redo stack.
    // We record a reverse patch against the ids that were affected so redo is also
    // patch-based (no full clone needed for redo pushes either).
    const makeRedoEntry = useCallback((entry: HistoryEntry): HistoryEntry => {
        if (entry.kind === 'patch') {
            // The redo entry re-applies `entry.patch.after`.
            // We need the current `before` values for those same ids.
            const before = buildReversePatch(dataRef.current, Object.keys(entry.patch.after));
            return { kind: 'patch', patch: { before, after: entry.patch.after } };
        }
        // For snapshot entries, still do a full clone (backward compat).
        return { kind: 'snapshot', map: new Map(dataRef.current), sideEffect: entry.sideEffect };
    }, [dataRef]);

    const undo = useCallback(() => {
        if (!undoStackRef.current.length) return;
        const entry = undoStackRef.current.pop()!;
        redoStackRef.current.push(makeRedoEntry(entry));
        if (entry.kind === 'patch') {
            setData(prev => applyPatch(prev, entry.patch.before));
        } else {
            entry.sideEffect?.undo();
            setData(entry.map);
        }
        clearSelectionState();
        setHistoryLen({ undo: undoStackRef.current.length, redo: redoStackRef.current.length });
    }, [setData, clearSelectionState, makeRedoEntry]);

    const redo = useCallback(() => {
        if (!redoStackRef.current.length) {
            // Repeating pushes its own undo entry, which clears the repeat; restore it
            // so Redo keeps repeating, as it does in Excel.
            const repeat = repeatRef.current;
            if (repeat) {
                repeat();
                setRepeatable(repeat);
            }
            return;
        }
        const entry = redoStackRef.current.pop()!;
        // Build the undo entry from current data before applying redo.
        if (entry.kind === 'patch') {
            const before = buildReversePatch(dataRef.current, Object.keys(entry.patch.after));
            undoStackRef.current.push({ kind: 'patch', patch: { before, after: entry.patch.after } });
            setData(prev => applyPatch(prev, entry.patch.after));
        } else {
            undoStackRef.current.push({ kind: 'snapshot', map: new Map(dataRef.current), sideEffect: entry.sideEffect });
            entry.sideEffect?.redo();
            setData(entry.map);
        }
        clearSelectionState();
        setHistoryLen({ undo: undoStackRef.current.length, redo: redoStackRef.current.length });
    }, [dataRef, setData, clearSelectionState, setRepeatable]);

    // Clears both history stacks AND selection — used when switching/deleting sheets
    // so undo history doesn't bleed across sheet boundaries.
    const resetHistoryAndSelection = useCallback(() => {
        clearSelectionState();
        undoStackRef.current = [];
        redoStackRef.current = [];
        setHistoryLen({ undo: 0, redo: 0 });
        setRepeatable(null);
    }, [clearSelectionState, setRepeatable]);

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
        undoStackRef,
        redoStackRef,
        snapshotBeforeEditRef,
        historyLen,
        canRepeat,
        setRepeatable,
        pushToUndo,
        pushPatchToUndo,
        undo,
        redo,
        selectAll,
        resetHistoryAndSelection,
    };
}
