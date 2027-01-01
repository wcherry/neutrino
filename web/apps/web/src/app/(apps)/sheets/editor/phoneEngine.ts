/**
 * The formula engine as the phone apps run it: this code itself, bundled into
 * `specs/sheet-formulas/engine.js` and run by the JavaScript engine on the
 * device. Two more implementations of `formula.ts` would come to disagree with
 * it, and the difference would be a wrong number in a shared file.
 *
 * Text in, text out, because that is what crosses into Swift and Kotlin cheaply.
 * `specs/sheet-formulas/README.md` describes the calls.
 */
import type { CellProps } from './types';
import { computeCell, recalculate, writeCell, type SheetRef } from './formula';
import { calculateWorkbook } from './recalculate';
import { evaluateSheets } from './hooks/sheetFileUtils';

/** Per sheet: a cell's id with what was typed in it and the value saved with it. */
interface OpenRequest { sheets: { name: string; cells: Record<string, [raw: string, value: string]> }[] }
/**
 * Per sheet, by position: what cells hold now. `""` empties one. With a saved
 * value beside it, that is kept if this engine can't work the formula out: undoing
 * a delete brings back the result as well as the formula.
 */
type EditRequest = Record<string, string | [raw: string, value: string]>[];

interface Result {
    /** Per sheet: values the app doesn't have yet. */
    values: Record<string, string>[];
    /** Per sheet: formulas with a saved result that this engine can't work out, and those that read them. */
    uncalculated: string[][];
}

let sheets: SheetRef[] = [];

/** Runs `change` and notes the cells it writes. */
function noting(change: () => void): Set<string>[] {
    const written = sheets.map(() => new Set<string>());
    sheets.forEach(({ data }, i) => {
        data.set = function (id, cell) {
            written[i].add(id);
            return Map.prototype.set.call(this, id, cell) as typeof data;
        };
    });
    try { change(); } finally { sheets.forEach(({ data }) => { delete (data as { set?: unknown }).set; }); }
    return written;
}

/** Which formulas can't be worked out depends on their text alone, so each is tried once. */
const unsupported = new Map<string, boolean>();

function isUnsupported(raw: string): boolean {
    if (!raw.startsWith('=')) return false;
    let known = unsupported.get(raw);
    if (known === undefined) unsupported.set(raw, known = !!computeCell(raw, new Map()).unsupported);
    return known;
}

function uncalculated({ data }: SheetRef): string[] {
    const found = new Set<string>();
    for (const [id, { raw }] of data) {
        if (raw && isUnsupported(raw)) found.add(id);
    }
    // A set gives what is added to it while it is being read.
    for (const id of found) for (const reader of data.get(id)?.dependents ?? []) found.add(reader);
    return Array.from(found);
}

function report(values: Record<string, string>[]): string {
    const result: Result = { values, uncalculated: sheets.map(uncalculated) };
    return JSON.stringify(result);
}

/** Takes in a workbook and calculates all of it. */
export function open(request: string): string {
    const { sheets: opened } = JSON.parse(request) as OpenRequest;
    sheets = opened.map(({ name, cells }) => ({
        name,
        data: new Map(Object.keys(cells).map(id => {
            const cell: CellProps = { id, raw: cells[id][0], value: cells[id][1], edit: false };
            return [id, cell] as [string, CellProps];
        })),
    }));
    for (const _ of evaluateSheets(sheets)) { /* all in one go */ }
    return report(sheets.map(({ data }, i) => {
        const values: Record<string, string> = {};
        for (const [id, cell] of data) {
            const value = cell.value ?? '';
            if (value !== (opened[i].cells[id]?.[1] ?? '')) values[id] = value;
        }
        return values;
    }));
}

/** Changes cells of the workbook taken in, all at once, and calculates what depends on them. */
export function edit(request: string): string {
    const edits = JSON.parse(request) as EditRequest;
    const written = noting(() => {
        edits.forEach((cells, i) => {
            if (!sheets[i]) return;
            const { data } = sheets[i], ids = Object.keys(cells);
            for (const id of ids) {
                const change = cells[id];
                const [raw, saved] = typeof change === 'string' ? [change, ''] : change;
                writeCell(id, raw, data, sheets);
                if (saved && isUnsupported(raw)) data.set(id, { ...data.get(id)!, value: saved });
            }
            recalculate(ids, data, sheets);
        });
        if (sheets.length > 1) calculateWorkbook(sheets, true);
    });
    return report(sheets.map(({ data }, i) => {
        const values: Record<string, string> = {};
        written[i].forEach(id => { values[id] = data.get(id)?.value ?? ''; });
        return values;
    }));
}
