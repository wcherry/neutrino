// Pure (no React) model of moving a block of cells, which is what pasting a cut
// does. A move is not a copy followed by a clear:
//
// - the moved formulas keep pointing at the cells they pointed at (a copy shifts
//   relative references by the distance travelled), and
// - every formula on the sheet that pointed into the block follows it to its
//   new position, including formulas inside the block itself.
//
// A range that lies entirely inside the block moves with it; a range that only
// overlaps it is left alone, as Excel and Google Sheets do.

import type { CellProps } from './types';
import { alphaToNum, numToAlpha, parseCellId } from './utils';
import { FORMULA_REFERENCE, rebuildFormulaGraph, type RectBounds } from './structuralShift';
import type { SheetRef } from './formula';

export type MoveScope = {
    /** Name of the sheet the block moved on; prefixed references naming it move too. */
    sheetName?: string;
};

function inside(bounds: RectBounds, row: number, col: number): boolean {
    return row >= bounds.minR && row <= bounds.maxR && col >= bounds.minC && col <= bounds.maxC;
}

/** Rewrites one formula's references into `source` for a move of (dRow, dCol). */
export function moveReferences(formula: string, source: RectBounds, dRow: number, dCol: number, scope: MoveScope = {}): string {
    if (!formula.startsWith('=') || (dRow === 0 && dCol === 0)) return formula;
    const sheet = scope.sheetName?.toLowerCase();
    return formula.replace(FORMULA_REFERENCE, (match, prefix: string | undefined, d1: string, col1: string, d2: string, row1: string, d3: string | undefined, col2: string | undefined, d4: string | undefined, row2: string | undefined) => {
        if (col1 === undefined) return match; // string literal
        if (prefix !== undefined && prefix.replace(/^'|'$/g, '').toLowerCase() !== sheet) return match;
        const c1 = alphaToNum(col1.toUpperCase()), r1 = parseInt(row1, 10);
        if (!inside(source, r1, c1)) return match;
        const p = prefix === undefined ? '' : `${prefix}!`;
        const start = `${d1}${numToAlpha(c1 + dCol)}${d2}${r1 + dRow}`;
        if (col2 === undefined) return `${p}${start}`;
        const c2 = alphaToNum(col2.toUpperCase()), r2 = parseInt(row2!, 10);
        if (!inside(source, r2, c2)) return match;
        return `${p}${start}:${d3}${numToAlpha(c2 + dCol)}${d4}${r2 + dRow}`;
    });
}

export type MoveBlockInput = {
    cells: Map<string, CellProps>;
    /** Ids of the cut cells; their bounding box is the block. */
    source: Iterable<string>;
    /** Top-left cell of the destination. */
    toRow: number;
    toCol: number;
    sheetName?: string;
    allSheets?: SheetRef[];
};

/**
 * The sheet after moving the cut block so its top-left lands on (toRow, toCol).
 * Returns a new map; the input is not modified. Cells the block lands on are
 * replaced, and blank positions in the block clear what was under them.
 */
export function moveBlock({ cells, source, toRow, toCol, sheetName, allSheets }: MoveBlockInput): Map<string, CellProps> {
    const ids = [...source];
    const coords = ids.map(parseCellId).filter((c): c is NonNullable<typeof c> => c !== null);
    if (coords.length === 0) return cells;
    const bounds: RectBounds = {
        minR: Math.min(...coords.map(c => c.row)), maxR: Math.max(...coords.map(c => c.row)),
        minC: Math.min(...coords.map(c => c.col)), maxC: Math.max(...coords.map(c => c.col)),
    };
    const dRow = toRow - bounds.minR;
    const dCol = toCol - bounds.minC;
    if (dRow === 0 && dCol === 0) return cells;

    const movedId = (id: string) => {
        const c = parseCellId(id);
        return c && inside(bounds, c.row, c.col) ? `${numToAlpha(c.col + dCol)}${c.row + dRow}` : id;
    };

    const next = new Map(cells);
    const moving: [string, CellProps][] = [];
    for (const id of ids) {
        const cell = cells.get(id);
        if (cell) moving.push([id, cell]);
        next.delete(id);
    }
    // Every destination position is overwritten, blank source positions included.
    for (const id of ids) next.delete(movedId(id));
    for (const [id, cell] of moving) {
        const to = movedId(id);
        next.set(to, {
            ...cell,
            id: to,
            edit: false,
            mergeAnchor: cell.mergeAnchor ? movedId(cell.mergeAnchor) : undefined,
        });
    }

    const scope = { sheetName };
    for (const [id, cell] of next) {
        if (!cell.raw?.startsWith('=')) continue;
        const raw = moveReferences(cell.raw, bounds, dRow, dCol, scope);
        if (raw !== cell.raw) next.set(id, { ...cell, raw });
    }
    rebuildFormulaGraph(next, allSheets);
    return next;
}
