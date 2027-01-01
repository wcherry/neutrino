// Pure (no React) model of moving a block of cells, which is what pasting a cut
// does. A move is not a copy followed by a clear:
//
// - the moved formulas keep pointing at the cells they pointed at (a copy shifts
//   relative references by the distance travelled), and
// - every formula in the workbook that pointed into the block follows it to its
//   new position: on the tab it was cut from, on other tabs (`Sheet1!A2`), and
//   inside the block itself.
//
// A range that lies entirely inside the block moves with it; a range that only
// overlaps it is left alone, as Excel and Google Sheets do (issue #338).
//
// When the block is pasted onto another tab, references to it gain that tab's
// name, and the moved formulas name the tab they came from, so each still reads
// the cells it read before. The iOS app implements the same rules in
// `CellMove.swift`; keep the two in step.

import type { CellProps } from './types';
import { alphaToNum, numToAlpha, parseCellId } from './utils';
import { FORMULA_REFERENCE, type RectBounds } from './structuralShift';
import { rebuildFormulaGraph } from './recalculate';

/** One move: the block on `sourceSheet` lands (dRow, dCol) away, on `destSheet`. */
export type MoveSpec = {
    sourceSheet: string;
    destSheet: string;
    block: RectBounds;
    dRow: number;
    dCol: number;
};

function inside(bounds: RectBounds, row: number, col: number): boolean {
    return row >= bounds.minR && row <= bounds.maxR && col >= bounds.minC && col <= bounds.maxC;
}

const sameSheet = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A sheet name as a formula prefix (without the `!`), quoted unless it is a plain identifier. */
export function sheetPrefix(name: string): string {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `'${name}'`;
}

/**
 * Rewrites one formula for a move. `host` is the tab the formula is on before
 * the move and `newHost` the tab it is on after; they differ only for a moved
 * formula pasted onto another tab.
 */
export function moveReferences(formula: string, move: MoveSpec, host: string, newHost: string = host): string {
    if (!formula.startsWith('=')) return formula;
    const relocated = !sameSheet(host, newHost);
    const travels = move.dRow !== 0 || move.dCol !== 0 || !sameSheet(move.sourceSheet, move.destSheet);
    if (!travels && !relocated) return formula;
    return formula.replace(FORMULA_REFERENCE, (match, prefix: string | undefined, d1: string, col1: string, d2: string, row1: string, d3: string | undefined, col2: string | undefined, d4: string | undefined, row2: string | undefined) => {
        if (col1 === undefined) return match; // string literal
        const refSheet = prefix === undefined ? host : prefix.replace(/^'|'$/g, '');
        const c1 = alphaToNum(col1.toUpperCase()), r1 = parseInt(row1, 10);
        const c2 = col2 === undefined ? c1 : alphaToNum(col2.toUpperCase());
        const r2 = row2 === undefined ? r1 : parseInt(row2, 10);
        const moves = travels && sameSheet(refSheet, move.sourceSheet)
            && inside(move.block, r1, c1) && inside(move.block, r2, c2);

        if (!moves) {
            // A formula that changed tabs keeps reading the tab it was written on.
            if (prefix !== undefined || !relocated) return match;
            return `${sheetPrefix(host)}!${match}`;
        }

        const target = move.destSheet;
        let p: string;
        if (prefix === undefined && sameSheet(target, newHost)) p = '';
        else if (prefix !== undefined && sameSheet(target, refSheet)) p = `${prefix}!`;
        else p = `${sheetPrefix(target)}!`;
        const start = `${d1}${numToAlpha(c1 + move.dCol)}${d2}${r1 + move.dRow}`;
        if (col2 === undefined) return `${p}${start}`;
        return `${p}${start}:${d3}${numToAlpha(c2 + move.dCol)}${d4}${r2 + move.dRow}`;
    });
}

export type WorkbookTab = { name: string; cells: Map<string, CellProps> };

export type MoveInput = {
    /** Every tab, in order. */
    sheets: WorkbookTab[];
    sourceIndex: number;
    destIndex: number;
    /** Ids of the cut cells; their bounding box is the block. */
    source: Iterable<string>;
    /** Top-left cell of the destination. */
    toRow: number;
    toCol: number;
};

/**
 * The tabs a move changes, by index, each as a new map; the inputs are not
 * modified. Cells the block lands on are replaced, and blank positions in the
 * block clear what was under them. Formula graphs are rebuilt.
 */
export function moveCells({ sheets, sourceIndex, destIndex, source, toRow, toCol }: MoveInput): Map<number, Map<string, CellProps>> {
    const changed = new Map<number, Map<string, CellProps>>();
    const from = sheets[sourceIndex];
    const to = sheets[destIndex];
    if (!from || !to) return changed;

    const ids = [...source];
    const coords = ids.map(parseCellId).filter((c): c is NonNullable<typeof c> => c !== null);
    if (coords.length === 0) return changed;
    const block: RectBounds = {
        minR: Math.min(...coords.map(c => c.row)), maxR: Math.max(...coords.map(c => c.row)),
        minC: Math.min(...coords.map(c => c.col)), maxC: Math.max(...coords.map(c => c.col)),
    };
    const move: MoveSpec = {
        sourceSheet: from.name,
        destSheet: to.name,
        block,
        dRow: toRow - block.minR,
        dCol: toCol - block.minC,
    };
    if (sourceIndex === destIndex && move.dRow === 0 && move.dCol === 0) return changed;

    const movedId = (id: string) => {
        const c = parseCellId(id);
        return c && inside(block, c.row, c.col) ? `${numToAlpha(c.col + move.dCol)}${c.row + move.dRow}` : id;
    };

    const sourceNext = new Map(from.cells);
    const moving: [string, CellProps][] = [];
    for (const id of ids) {
        const cell = from.cells.get(id);
        if (cell) moving.push([id, cell]);
        sourceNext.delete(id);
    }
    changed.set(sourceIndex, sourceNext);
    const destNext = sourceIndex === destIndex ? sourceNext : new Map(to.cells);
    changed.set(destIndex, destNext);

    // Every destination position is overwritten, blank source positions included.
    const landed = new Set<string>();
    for (const id of ids) destNext.delete(movedId(id));
    for (const [id, cell] of moving) {
        const at = movedId(id);
        landed.add(at);
        destNext.set(at, {
            ...cell,
            id: at,
            edit: false,
            raw: cell.raw?.startsWith('=') ? moveReferences(cell.raw, move, from.name, to.name) : cell.raw,
            mergeAnchor: cell.mergeAnchor ? movedId(cell.mergeAnchor) : undefined,
        });
    }

    sheets.forEach((tab, index) => {
        const cells = changed.get(index) ?? tab.cells;
        let next = changed.get(index);
        for (const [id, cell] of cells) {
            if (index === destIndex && landed.has(id)) continue;
            if (!cell.raw?.startsWith('=')) continue;
            const raw = moveReferences(cell.raw, move, tab.name);
            if (raw === cell.raw) continue;
            if (!next) { next = new Map(cells); changed.set(index, next); }
            // A paste can land before the editor commits the cell it is leaving, so a
            // rewritten cell may still carry that cell's edit flag, which would show
            // its formula in place of its value until it was edited again.
            next.set(id, { ...cell, raw, edit: false });
        }
    });

    const allSheets = sheets.map((tab, i) => ({ name: tab.name, data: changed.get(i) ?? tab.cells }));
    for (const cells of changed.values()) rebuildFormulaGraph(cells, allSheets);
    return changed;
}
