import type { CellProps } from './types';
import { CIRCULAR_REFERENCE, calculationOrder, computeCell, precedentsOf, propagateDeps, recomputed, savedOr, sheetCalculationOrder, type SheetRef } from './formula';
import { crossSheetReferences } from './utils';

type Cells = Map<string, CellProps>;

/** Functions whose value changes though nothing they read does. */
const VOLATILE = /\b(RAND|RANDBETWEEN|RANDARRAY|NOW)\s*\(/i;

/** Reads cells its text doesn't name. */
const OFFSET = /\bOFFSET\s*\(/i;

const isFormula = (cell: CellProps | undefined) => !!cell?.raw?.startsWith('=');
const readsAnotherSheet = (cell: CellProps) => cell.raw!.includes('!') && crossSheetReferences(cell.raw!).length > 0;

/**
 * Which formulas read each cell, in the order of `formulaIds`. Worked out per distinct formula
 * text, not per formula: twenty totals of one column are one list, shared by every cell in it.
 */
function dependentsOf(cells: Map<string, CellProps>, formulaIds: string[]): Map<string, string[]> {
    const order = new Map<string, number>();
    const readersByRaw = new Map<string, string[]>();
    formulaIds.forEach((id, i) => {
        order.set(id, i);
        const raw = cells.get(id)!.raw!;
        const readers = readersByRaw.get(raw);
        if (readers) readers.push(id);
        else readersByRaw.set(raw, [id]);
    });
    const dependents = new Map<string, string[]>();
    // Cells read by several different formulas, whose lists are joined and put in order at the end.
    const several = new Map<string, string[][]>();
    for (const [raw, readers] of readersByRaw) {
        for (const depId of precedentsOf(raw)) {
            const first = dependents.get(depId);
            if (!first) { dependents.set(depId, readers); continue; }
            const lists = several.get(depId);
            if (lists) lists.push(readers);
            else several.set(depId, [first, readers]);
        }
    }
    for (const [depId, lists] of several) {
        dependents.set(depId, lists.flat().sort((a, b) => order.get(a)! - order.get(b)!));
    }
    return dependents;
}

/** Brings every cell's `deps` and `dependents` in line with the formulas. Returns the formulas' ids. */
export function linkFormulas(cells: Cells): string[] {
    const formulaIds: string[] = [];
    for (const [id, cell] of cells) {
        if (isFormula(cell)) formulaIds.push(id);
    }
    const dependents = dependentsOf(cells, formulaIds);
    for (const [id, cell] of cells) {
        const deps = precedentsOf(cell.raw ?? '');
        const readBy = dependents.get(id) ?? [];
        // Most cells are plain values nothing reads; they are left as they are.
        if (!deps.length && !readBy.length && !cell.deps?.length && !cell.dependents?.length) continue;
        cells.set(id, { ...cell, deps, dependents: readBy });
    }
    for (const [id, readBy] of dependents) {
        if (!cells.has(id)) cells.set(id, { id, raw: '', value: '', edit: false, dependents: readBy });
    }
    return formulaIds;
}

/**
 * Brings deps, dependents and values back in line after formulas were rewritten
 * or cells moved. Mutates `cells`.
 */
export function rebuildFormulaGraph(cells: Cells, allSheets?: SheetRef[]): void {
    calculateSheet(cells, linkFormulas(cells), allSheets);
}

/** Calculates the formulas of a sheet whose links are in place. Mutates `cells`. */
export function calculateSheet(cells: Cells, formulaIds: string[], allSheets?: SheetRef[]): void {
    const { order, onCycle } = sheetCalculationOrder(cells, formulaIds);
    calculate(order.map(id => ({ cells, id, isCircular: onCycle.has(id) })), allSheets);
}

/**
 * Calculates the formulas of a whole workbook whose links are in place, so that
 * one that reads another sheet comes after what it reads there. Mutates the maps.
 *
 * `onlyAcrossSheets` leaves alone what can't have changed when each sheet is up
 * to date on its own.
 */
export function calculateWorkbook(sheets: SheetRef[], onlyAcrossSheets = false): void {
    interface Node { cells: Cells; id: string; isCircular: boolean }
    const nodes = sheets.map(() => new Map<string, Node>());
    sheets.forEach(({ data }, i) => {
        for (const [id, cell] of data) {
            if (isFormula(cell)) nodes[i].set(id, { cells: data, id, isCircular: false });
        }
    });
    const sheetIndex = new Map<string, number>();
    sheets.forEach(({ name }, i) => {
        // The first of two with one name, as a formula finds it.
        if (!sheetIndex.has(name.toLowerCase())) sheetIndex.set(name.toLowerCase(), i);
    });

    const known = sheets.map(() => new Map<string, Node[]>());
    const reads = new Map<Node, Node[]>();
    const readsOf = (node: Node, i: number) => {
        const raw = node.cells.get(node.id)!.raw!;
        let out = known[i].get(raw);
        if (!out) {
            out = precedentsOf(raw).flatMap(id => nodes[i].get(id) ?? []);
            for (const { sheet, id } of crossSheetReferences(raw)) {
                const other = nodes[sheetIndex.get(sheet.toLowerCase()) ?? -1]?.get(id);
                if (other) out.push(other);
            }
            known[i].set(raw, out);
        }
        return out;
    };
    nodes.forEach((sheet, i) => sheet.forEach(node => reads.set(node, readsOf(node, i))));

    const { order, onCycle } = calculationOrder(reads.keys(), node => reads.get(node)!);
    for (const node of onCycle) node.isCircular = true;
    if (!onlyAcrossSheets) return calculate(order, sheets);

    const changed = new Set<Node>();
    calculate(order, sheets, node => readsAnotherSheet(node.cells.get(node.id)!) || reads.get(node)!.some(read => changed.has(read)),
        node => changed.add(node));
}

function calculate<N extends { cells: Cells; id: string; isCircular: boolean }>(
    order: N[], allSheets?: SheetRef[], isWanted?: (node: N) => boolean, onChange?: (node: N) => void,
): void {
    const set = (node: N, value: string) => {
        const cell = node.cells.get(node.id)!;
        if (value === cell.value) return false;
        node.cells.set(node.id, { ...cell, value });
        onChange?.(node);
        return true;
    };
    // What a formula reads is settled before the first one with its text is reached,
    // so on one sheet the same text always has the same value.
    const known = new Map<Cells, Map<string, string>>();
    const offsets: N[] = [];
    for (const node of order) {
        if (isWanted && !isWanted(node)) continue;
        const cell = node.cells.get(node.id)!, raw = cell.raw!;
        if (node.isCircular) { set(node, CIRCULAR_REFERENCE); continue; }
        if (OFFSET.test(raw)) offsets.push(node);
        let values = known.get(node.cells);
        if (!values) known.set(node.cells, values = new Map());
        let value = values.get(raw);
        if (value === undefined) {
            const result = computeCell(raw, node.cells, allSheets);
            value = savedOr(result, cell);
            if (!result.unsupported && !VOLATILE.test(raw) && !OFFSET.test(raw)) values.set(raw, value);
        }
        set(node, value);
    }
    // One of these may have been worked out before a cell it turned out to read.
    for (const node of offsets) {
        if (set(node, recomputed(node.cells.get(node.id)!, node.cells, allSheets))) {
            propagateDeps(node.id, node.cells, new Set([node.id]), allSheets);
        }
    }
}

/**
 * The sheets, with what they read from one another up to date. Editing a sheet
 * recalculates that sheet only, so this is for when another is shown or saved.
 * The maps are copied if anything may change.
 */
export function refreshAcrossSheets(sheets: Cells[], names: string[]): Cells[] {
    if (sheets.length < 2 || !sheets.some(cells => [...cells.values()].some(cell => isFormula(cell) && readsAnotherSheet(cell)))) return sheets;
    const copies = sheets.map(cells => new Map(cells));
    calculateWorkbook(copies.map((data, i) => ({ name: names[i] ?? '', data })), true);
    return copies;
}
