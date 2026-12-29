import type { CellProps, SheetFile } from '../types';
import { CIRCULAR_REFERENCE, cellsOnCycles, computeCell, precedentsOf, type SheetRef } from '../formula';
import { VOLATILE, dependentsOf } from '../structuralShift';

/**
 * First pass: build a CellProps map from saved cell records, carrying over the
 * pre-computed value so formula lookups have a baseline during evaluation.
 */
export function buildRawSheetMap(sheetData: SheetFile['sheets'][0]): Map<string, CellProps> {
    return new Map(
        Object.values(sheetData.cells).map(c => [
            c.id,
            { id: c.id, raw: c.raw, value: c.value, edit: false, cellStyle: c.cellStyle,
                colSpan: c.colSpan, rowSpan: c.rowSpan, mergeAnchor: c.mergeAnchor },
        ])
    );
}

/** Reads cells its text does not name (OFFSET), or names on another sheet. */
const READS_UNLISTED = /!|\bOFFSET\s*\(/i;

/**
 * Second pass: evaluate all formulas in a sheet with access to all sheets
 * (needed for cross-sheet references like =Beta!C4).
 * Mutates the map in-place so each cell sees freshly computed values from
 * cells evaluated earlier in iteration order, enabling formula chains to work.
 *
 * Also builds the reverse dependency graph: after evaluating every formula
 * the `dependents` array on each referenced cell is populated so that
 * propagateDeps can cascade recalculation when a cell value changes.
 */
export function evaluateSheetMap(map: Map<string, CellProps>, allSheets: SheetRef[]): Map<string, CellProps> {
    // Pass 1: what each formula reads, and what reads each cell. One list per cell: adding to it a
    // formula at a time held a sheet of long ranges for seconds as it opened.
    const formulaIds: string[] = [];
    for (const [id, cell] of map) {
        map.set(id, { ...cell, deps: precedentsOf(cell.raw || '') });
        if (cell.raw?.startsWith('=')) formulaIds.push(id);
    }
    const dependents = dependentsOf(map, formulaIds);
    const onCycle = cellsOnCycles(map, formulaIds);
    // Pass 2: evaluate. The same formula text has the same value until a cell some formula reads
    // changes; one that reads cells the graph does not list is always worked out.
    const known = new Map<string, string>();
    for (const [id, cell] of map) {
        const raw = cell.raw || '';
        let value: string;
        if (onCycle.has(id)) value = CIRCULAR_REFERENCE;
        else {
            value = known.get(raw) ?? computeCell(raw, map, allSheets).value;
            if (raw.startsWith('=') && !READS_UNLISTED.test(raw) && !VOLATILE.test(raw)) known.set(raw, value);
        }
        if (value === cell.value) continue;
        map.set(id, { ...cell, value });
        if (dependents.has(id)) known.clear();
    }
    for (const [id, readBy] of dependents) {
        map.set(id, { ...(map.get(id) ?? { id, value: '', raw: '', edit: false }), dependents: readBy });
    }
    return map;
}

/**
 * Combinator on top of buildRawSheetMap/evaluateSheetMap: turns a persisted
 * SheetFile into the `{ name, data }[]` shape that `useSheets.replaceAllSheets`
 * / `handleImportSheet` expect, with full cross-sheet formula evaluation.
 */
export function sheetFileToSheetsData(file: SheetFile): { name: string; data: Map<string, CellProps> }[] {
    const rawSheets = file.sheets ?? [];
    if (rawSheets.length === 0) return [];
    const names = rawSheets.map((s, i) => s.name ?? `Sheet ${i + 1}`);
    const rawMaps = rawSheets.map(buildRawSheetMap);
    const allSheets: SheetRef[] = names.map((name, i) => ({ name, data: rawMaps[i] }));
    const allData = rawMaps.map(rawMap => evaluateSheetMap(rawMap, allSheets));
    return names.map((name, i) => ({ name, data: allData[i] }));
}
