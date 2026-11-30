/**
 * Issue #305, the Sheets items not covered by #313: circular references (19),
 * cut-and-paste as a move (7), sorting a range with a header row and a chosen
 * key (4), column AutoComplete (3) and which clicks select headers (8).
 */
import { describe, it, expect } from 'vitest';
import { computeCell, formulaReachesCell, CIRCULAR_REFERENCE } from '../../app/(apps)/sheets/editor/formula';
import { moveBlock, moveReferences } from '../../app/(apps)/sheets/editor/moveCells';
import { compareCellValues, looksLikeHeader, sortRange, usedBounds } from '../../app/(apps)/sheets/editor/sortRange';
import { columnCompletion } from '../../app/(apps)/sheets/editor/autocomplete';
import { headerClickModifiers, isContextClick } from '../../app/(apps)/sheets/editor/headerSelection';
import { rebuildFormulaGraph } from '../../app/(apps)/sheets/editor/structuralShift';
import type { CellProps } from '../../app/(apps)/sheets/editor/types';

function sheet(entries: Record<string, string>): Map<string, CellProps> {
    const map = new Map<string, CellProps>();
    for (const [id, raw] of Object.entries(entries)) map.set(id, { id, raw, value: raw, edit: false });
    rebuildFormulaGraph(map);
    return map;
}
const values = (m: Map<string, CellProps>, ...ids: string[]) => ids.map(id => m.get(id)?.value ?? '');
const raws = (m: Map<string, CellProps>, ...ids: string[]) => ids.map(id => m.get(id)?.raw ?? '');

describe('circular references', () => {
    it('a formula naming its own cell is an error, not its old value plus the rest', () => {
        const data = sheet({ G2: '1', G3: '2', G4: '10' });
        expect(computeCell('=G3+G2+G4', data, undefined, 'G4').value).toBe(CIRCULAR_REFERENCE);
    });

    it('finds a cycle through other formulas and through ranges', () => {
        const data = sheet({ A1: '=B1+1', B1: '=SUM(C1:C3)', C2: '=5' });
        expect(formulaReachesCell('C2', ['A1'], data)).toBe(true);
        expect(computeCell('=A1', data, undefined, 'C2').value).toBe(CIRCULAR_REFERENCE);
    });

    it('leaves an ordinary formula alone', () => {
        const data = sheet({ A1: '2', A2: '3' });
        expect(computeCell('=A1*A2', data, undefined, 'A3').value).toBe('6');
    });

    it('a load marks every cell of the cycle', () => {
        const data = new Map<string, CellProps>([
            ['A1', { id: 'A1', raw: '=B1+1', value: '', edit: false }],
            ['B1', { id: 'B1', raw: '=A1+1', value: '', edit: false }],
        ]);
        rebuildFormulaGraph(data);
        expect(values(data, 'A1', 'B1')).toEqual([CIRCULAR_REFERENCE, CIRCULAR_REFERENCE]);
    });
});

describe('cut and paste moves cells', () => {
    it('moved formulas keep their references, and formulas pointing in follow', () => {
        const data = sheet({ A1: '5', B1: '=A1*2', D1: '=A1+B1' });
        const moved = moveBlock({ cells: data, source: ['A1', 'B1'], toRow: 3, toCol: 1 });
        expect(moved.has('A1')).toBe(false);
        expect(moved.has('B1')).toBe(false);
        expect(raws(moved, 'A3', 'B3', 'D1')).toEqual(['5', '=A3*2', '=A3+B3']);
        expect(values(moved, 'B3', 'D1')).toEqual(['10', '15']);
    });

    it('a range moves only when it lies inside the block', () => {
        const block = { minR: 1, maxR: 2, minC: 1, maxC: 1 };
        expect(moveReferences('=SUM(A1:A2)', block, 0, 2)).toBe('=SUM(C1:C2)');
        expect(moveReferences('=SUM(A1:A3)', block, 0, 2)).toBe('=SUM(A1:A3)');
        expect(moveReferences('=$A$1+"A1"', block, 0, 2)).toBe('=$C$1+"A1"');
        expect(moveReferences('=Other!A1', block, 0, 2, { sheetName: 'Sheet 1' })).toBe('=Other!A1');
    });

    it('an overlapping move keeps every value', () => {
        const data = sheet({ A1: 'a', A2: 'b' });
        const moved = moveBlock({ cells: data, source: ['A1', 'A2'], toRow: 2, toCol: 1 });
        expect(moved.has('A1')).toBe(false);
        expect(raws(moved, 'A2', 'A3')).toEqual(['a', 'b']);
    });
});

describe('sorting a range', () => {
    const table = () => sheet({
        A1: 'Name', B1: 'Amount', C1: 'Double',
        A2: 'Cara', B2: '30', C2: '=B2*2',
        A3: 'Abe', B3: '5', C3: '=B3*2',
        A4: 'Bea', B4: '100', C4: '=B4*2',
    });

    it('keeps the header row and sorts by the chosen column', () => {
        const data = table();
        const result = sortRange({ cells: data, bounds: usedBounds(data)!, keys: [{ col: 2, ascending: false }], hasHeader: true });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(raws(result.cells, 'A1', 'A2', 'A3', 'A4')).toEqual(['Name', 'Bea', 'Cara', 'Abe']);
        // A per-row formula still reads its own row.
        expect(raws(result.cells, 'C2', 'C3', 'C4')).toEqual(['=B2*2', '=B3*2', '=B4*2']);
        expect(values(result.cells, 'C2', 'C3', 'C4')).toEqual(['200', '60', '10']);
    });

    it('sorts numbers as numbers', () => {
        const data = table();
        const result = sortRange({ cells: data, bounds: usedBounds(data)!, keys: [{ col: 2, ascending: true }], hasHeader: true });
        if (!result.ok) throw new Error('sort failed');
        expect(raws(result.cells, 'B2', 'B3', 'B4')).toEqual(['5', '30', '100']);
    });

    it('breaks ties on the next key', () => {
        const data = sheet({ A1: 'x', B1: '2', A2: 'y', B2: '1', A3: 'x', B3: '1' });
        const result = sortRange({ cells: data, bounds: usedBounds(data)!, keys: [{ col: 1, ascending: true }, { col: 2, ascending: true }], hasHeader: false });
        if (!result.ok) throw new Error('sort failed');
        expect(raws(result.cells, 'A1', 'B1', 'A2', 'B2', 'A3', 'B3')).toEqual(['x', '1', 'x', '2', 'y', '1']);
    });

    it('guesses a header over numbers, but not over a list of names', () => {
        expect(looksLikeHeader(table(), { minR: 1, maxR: 4, minC: 1, maxC: 3 })).toBe(true);
        const names = sheet({ A1: 'Cara', A2: 'Abe', A3: 'Bea' });
        expect(looksLikeHeader(names, { minR: 1, maxR: 3, minC: 1, maxC: 1 })).toBe(false);
    });

    it('puts blanks last in either direction', () => {
        expect(compareCellValues('', 'a', true)).toBeGreaterThan(0);
        expect(compareCellValues('', 'a', false)).toBeGreaterThan(0);
    });

    it('refuses a range holding a merge', () => {
        const data = sheet({ A1: 'b', A2: 'a' });
        data.set('A1', { ...data.get('A1')!, colSpan: 2 });
        const result = sortRange({ cells: data, bounds: { minR: 1, maxR: 2, minC: 1, maxC: 2 }, keys: [{ col: 1, ascending: true }], hasHeader: false });
        expect(result).toEqual({ ok: false, reason: 'merged' });
    });
});

describe('column AutoComplete', () => {
    const column = sheet({ A1: 'Groceries', A2: 'Gas', A3: 'Rent', B1: 'Gym', A4: '=A1' });

    it('completes when one value in the column fits', () => {
        expect(columnCompletion(column, 'A9', 'gr')).toBe('groceries');
        expect(columnCompletion(column, 'A9', 'R')).toBe('Rent');
    });

    it('offers nothing while two values fit, or from another column', () => {
        expect(columnCompletion(column, 'A9', 'G')).toBeNull();
        expect(columnCompletion(column, 'C9', 'Gy')).toBeNull();
    });

    it('never completes numbers or formulas, or a value already typed in full', () => {
        const nums = sheet({ A1: '123', A2: 'Rent' });
        expect(columnCompletion(nums, 'A9', '12')).toBeNull();
        expect(columnCompletion(nums, 'A9', '=R')).toBeNull();
        expect(columnCompletion(nums, 'A9', 'Rent')).toBeNull();
    });
});

describe('header clicks', () => {
    const click = (over: Partial<{ button: number; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }> = {}) =>
        ({ button: 0, ctrlKey: false, metaKey: false, shiftKey: false, ...over });

    it('a Mac Ctrl+click opens the menu and does not change the selection', () => {
        expect(isContextClick(click({ ctrlKey: true }), 'mac')).toBe(true);
        expect(headerClickModifiers(click({ metaKey: true }), 'mac').toggle).toBe(true);
    });

    it('elsewhere Ctrl+click toggles a header', () => {
        expect(isContextClick(click({ ctrlKey: true }), 'other')).toBe(false);
        expect(headerClickModifiers(click({ ctrlKey: true }), 'other').toggle).toBe(true);
    });

    it('a right-click never selects', () => {
        expect(isContextClick(click({ button: 2 }), 'other')).toBe(true);
    });
});
