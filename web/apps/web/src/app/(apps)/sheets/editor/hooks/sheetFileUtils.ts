import type { CellProps, SheetFile } from '../types';
import { computeCell, type SheetRef } from '../formula';
import { calculateSheet, calculateWorkbook, linkFormulas } from '../recalculate';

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

/** Gives what was typed its value, which for a number like "1,234" is the plain number, and links the formulas. */
function prepare(map: Map<string, CellProps>): string[] {
    for (const [id, cell] of map) {
        const raw = cell.raw || '';
        if (raw.startsWith('=')) continue;
        const { value } = computeCell(raw, map);
        if (value !== cell.value) map.set(id, { ...cell, value });
    }
    return linkFormulas(map);
}

/**
 * Second pass: calculate every formula in a sheet, with access to all sheets
 * (needed for cross-sheet references like =Beta!C4), and link each cell to the
 * formulas that read it so that `propagateDeps` can recalculate them when it
 * changes. Mutates the map.
 */
export function evaluateSheetMap(map: Map<string, CellProps>, allSheets: SheetRef[]): Map<string, CellProps> {
    calculateSheet(map, prepare(map), allSheets);
    return map;
}

/**
 * `evaluateSheetMap` for a whole workbook: a formula that reads another sheet is
 * calculated after what it reads there. Pauses where it is a part way through.
 */
export function* evaluateSheets(sheets: SheetRef[]): Generator<void> {
    const formulas: string[][] = [];
    for (const { data } of sheets) { formulas.push(prepare(data)); yield; }
    if (sheets.some(({ data }, i) => formulas[i].some(id => data.get(id)!.raw!.includes('!')))) {
        calculateWorkbook(sheets);
        return;
    }
    for (let i = 0; i < sheets.length; i++) { calculateSheet(sheets[i].data, formulas[i], sheets); yield; }
}

/**
 * Combinator on top of buildRawSheetMap/evaluateSheets: turns a persisted
 * SheetFile into the `{ name, data }[]` shape that `useSheets.replaceAllSheets`
 * / `handleImportSheet` expect, with full cross-sheet formula evaluation.
 */
export function sheetFileToSheetsData(file: SheetFile): { name: string; data: Map<string, CellProps> }[] {
    const rawSheets = file.sheets ?? [];
    if (rawSheets.length === 0) return [];
    const names = rawSheets.map((s, i) => s.name ?? `Sheet ${i + 1}`);
    const rawMaps = rawSheets.map(buildRawSheetMap);
    const allSheets: SheetRef[] = names.map((name, i) => ({ name, data: rawMaps[i] }));
    for (const _ of evaluateSheets(allSheets)) { /* all in one go */ }
    return allSheets;
}
