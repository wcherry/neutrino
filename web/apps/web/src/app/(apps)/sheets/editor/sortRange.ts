// Pure (no React) sorting of a block of rows by one or more of its columns.
//
// A sort moves whole rows of the block, nothing outside it. A header row, when
// there is one, stays where it is. Formulas travel with their row the way a copy
// would move them: `=B2*C2` sorted from row 2 to row 5 becomes `=B5*C5`, and
// `$` references stay put. That matches Google Sheets, and it is what keeps a
// per-row formula (a line total) reading its own row after the sort.

import type { CellProps } from './types';
import { decodeFormula, encodeFormula, numToAlpha, parseCellId } from './utils';
import { type RectBounds } from './structuralShift';
import { rebuildFormulaGraph } from './recalculate';
import type { SheetRef } from './formula';

export type SortKey = {
    /** 1-based column the rows are ordered by. */
    col: number;
    ascending: boolean;
};

export type SortRangeInput = {
    cells: Map<string, CellProps>;
    bounds: RectBounds;
    keys: SortKey[];
    /** The block's first row is a header, which is left where it is. */
    hasHeader: boolean;
    allSheets?: SheetRef[];
};

export type SortRangeResult =
    | { ok: true; cells: Map<string, CellProps> }
    | { ok: false; reason: 'merged' | 'empty' };

function displayed(cell: CellProps | undefined): string {
    return String(cell?.value ?? cell?.raw ?? '');
}

function isNumeric(s: string): boolean {
    return s.trim() !== '' && !isNaN(Number(s));
}

/**
 * Orders two cell values. Blanks always go last, whichever the direction, as in
 * Excel and Google Sheets; numbers sort as numbers and before text.
 */
export function compareCellValues(a: string, b: string, ascending: boolean): number {
    if (a === '' && b !== '') return 1;
    if (b === '' && a !== '') return -1;
    if (a === '' && b === '') return 0;
    const an = isNumeric(a), bn = isNumeric(b);
    let cmp: number;
    if (an && bn) cmp = Number(a) - Number(b);
    else if (an !== bn) cmp = an ? -1 : 1;
    else cmp = a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
    return ascending ? cmp : -cmp;
}

/**
 * Whether the block's first row looks like a header, the default the sort
 * dialog offers: every cell in it is text, and it is either bold or sits above a
 * column of numbers. A list of names is all text and gets no header; the user
 * can still tick the box.
 */
export function looksLikeHeader(cells: Map<string, CellProps>, bounds: RectBounds): boolean {
    if (bounds.maxR <= bounds.minR) return false;
    let sawCell = false;
    let bold = true;
    let numbersBelow = false;
    for (let c = bounds.minC; c <= bounds.maxC; c++) {
        const top = cells.get(`${numToAlpha(c)}${bounds.minR}`);
        const text = displayed(top);
        if (text === '') continue;
        if (isNumeric(text)) return false;
        sawCell = true;
        if (top?.cellStyle?.fontWeight !== 'bold') bold = false;
        if (!numbersBelow) {
            let numeric = 0, filled = 0;
            for (let r = bounds.minR + 1; r <= bounds.maxR; r++) {
                const v = displayed(cells.get(`${numToAlpha(c)}${r}`));
                if (v === '') continue;
                filled++;
                if (isNumeric(v)) numeric++;
            }
            if (filled > 0 && numeric * 2 > filled) numbersBelow = true;
        }
    }
    return sawCell && (bold || numbersBelow);
}

/** The used area of the sheet: A1 to the last row and column holding anything. */
export function usedBounds(cells: Map<string, CellProps>): RectBounds | null {
    let maxR = 0, maxC = 0;
    for (const [id, cell] of cells) {
        if ((cell.raw ?? '') === '' && !cell.mergeAnchor) continue;
        const p = parseCellId(id);
        if (!p) continue;
        if (p.row > maxR) maxR = p.row;
        if (p.col > maxC) maxC = p.col;
    }
    return maxR === 0 ? null : { minR: 1, maxR, minC: 1, maxC };
}

export function sortRange({ cells, bounds, keys, hasHeader, allSheets }: SortRangeInput): SortRangeResult {
    const firstRow = hasHeader ? bounds.minR + 1 : bounds.minR;
    if (firstRow > bounds.maxR || keys.length === 0) return { ok: false, reason: 'empty' };

    const rows: { from: number; cells: Map<number, CellProps> }[] = [];
    for (let r = firstRow; r <= bounds.maxR; r++) rows.push({ from: r, cells: new Map() });
    for (const [id, cell] of cells) {
        const p = parseCellId(id);
        if (!p || p.row < firstRow || p.row > bounds.maxR || p.col < bounds.minC || p.col > bounds.maxC) continue;
        // A merge would be torn apart by moving rows independently.
        if (cell.mergeAnchor || (cell.rowSpan ?? 1) > 1 || (cell.colSpan ?? 1) > 1) return { ok: false, reason: 'merged' };
        rows[p.row - firstRow].cells.set(p.col, cell);
    }

    // Array.prototype.sort is stable, so rows that tie on every key keep their order.
    rows.sort((a, b) => {
        for (const key of keys) {
            const cmp = compareCellValues(displayed(a.cells.get(key.col)), displayed(b.cells.get(key.col)), key.ascending);
            if (cmp !== 0) return cmp;
        }
        return 0;
    });

    const next = new Map(cells);
    for (const row of rows) {
        for (const col of row.cells.keys()) next.delete(`${numToAlpha(col)}${row.from}`);
    }
    rows.forEach((row, i) => {
        const to = firstRow + i;
        for (const [col, cell] of row.cells) {
            const id = `${numToAlpha(col)}${to}`;
            const raw = cell.raw?.startsWith('=') && to !== row.from
                ? decodeFormula(encodeFormula(cell.raw, row.from, col), to, col)
                : cell.raw;
            next.set(id, { ...cell, id, raw, edit: false });
        }
    });
    rebuildFormulaGraph(next, allSheets);
    return { ok: true, cells: next };
}
