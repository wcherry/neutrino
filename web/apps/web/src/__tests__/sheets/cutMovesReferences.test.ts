/**
 * Issue #338: pasting a cut moves the cells, and every formula in the workbook
 * that pointed at them follows, on any tab. A range follows only when it lies
 * wholly inside the cut block, as in Excel and Google Sheets.
 *
 * MOVE_REFERENCE_CASES is mirrored in the iOS app's CellMoveTests.swift; change
 * both together.
 */
import { describe, it, expect } from 'vitest';
import { moveCells, moveReferences, sheetPrefix, type MoveSpec } from '../../app/(apps)/sheets/editor/moveCells';
import { rebuildFormulaGraph } from '../../app/(apps)/sheets/editor/structuralShift';
import type { CellProps } from '../../app/(apps)/sheets/editor/types';

const A1_A2_RIGHT_2: MoveSpec = { sourceSheet: 'Sheet1', destSheet: 'Sheet1', block: { minR: 1, maxR: 2, minC: 1, maxC: 1 }, dRow: 0, dCol: 2 };
const A2_TO_NET_WORTH_B2: MoveSpec = { sourceSheet: 'Sheet1', destSheet: 'Net Worth', block: { minR: 2, maxR: 2, minC: 1, maxC: 1 }, dRow: 0, dCol: 1 };
const A2_TO_B2: MoveSpec = { sourceSheet: 'Sheet1', destSheet: 'Sheet1', block: { minR: 2, maxR: 2, minC: 1, maxC: 1 }, dRow: 0, dCol: 1 };

// [move, host, newHost, formula, expected]
const MOVE_REFERENCE_CASES: [MoveSpec, string, string, string, string][] = [
    [A1_A2_RIGHT_2, 'Sheet1', 'Sheet1', '=SUM(A1:A2)', '=SUM(C1:C2)'],
    [A1_A2_RIGHT_2, 'Sheet1', 'Sheet1', '=SUM(A1:A3)', '=SUM(A1:A3)'],
    [A1_A2_RIGHT_2, 'Sheet1', 'Sheet1', '=$A$1+"A1"', '=$C$1+"A1"'],
    [A1_A2_RIGHT_2, 'Sheet1', 'Sheet1', '=Other!A1', '=Other!A1'],
    [A1_A2_RIGHT_2, 'Sheet2', 'Sheet2', '=Sheet1!A2*2', '=Sheet1!C2*2'],
    [A1_A2_RIGHT_2, 'Sheet2', 'Sheet2', '=A2', '=A2'],
    [A1_A2_RIGHT_2, 'Sheet2', 'Sheet2', '=sheet1!A2', '=sheet1!C2'],
    [A2_TO_B2, 'Sheet1', 'Sheet1', '=SUM(A1:A4)', '=SUM(A1:A4)'],
    [A2_TO_B2, 'Sheet1', 'Sheet1', '=A2+A3', '=B2+A3'],
    [A2_TO_NET_WORTH_B2, 'Sheet1', 'Sheet1', '=A2+A3', "='Net Worth'!B2+A3"],
    [A2_TO_NET_WORTH_B2, 'Other', 'Other', '=Sheet1!A2', "='Net Worth'!B2"],
    [A2_TO_NET_WORTH_B2, 'Sheet1', 'Sheet1', "='Net Worth'!B2", "='Net Worth'!B2"],
    [A2_TO_NET_WORTH_B2, 'Net Worth', 'Net Worth', '=A2', '=A2'],
    [A2_TO_NET_WORTH_B2, 'Net Worth', 'Net Worth', '=Sheet1!A2', "='Net Worth'!B2"],
    [A2_TO_NET_WORTH_B2, 'Sheet1', 'Net Worth', '=A1+A2', '=Sheet1!A1+B2'],
];

function tab(entries: Record<string, string>): Map<string, CellProps> {
    const map = new Map<string, CellProps>();
    for (const [id, raw] of Object.entries(entries)) map.set(id, { id, raw, value: raw, edit: false });
    return map;
}

describe('moveReferences', () => {
    it.each(MOVE_REFERENCE_CASES)('%#: on %s→%s %s becomes %s', (move, host, newHost, formula, expected) => {
        expect(moveReferences(formula, move, host, newHost)).toBe(expected);
    });

    it('quotes a sheet name only when it needs it', () => {
        expect(sheetPrefix('Sheet1')).toBe('Sheet1');
        expect(sheetPrefix('Net Worth')).toBe("'Net Worth'");
    });
});

describe('moveCells', () => {
    it('the #338 example: a cell cut from the middle of a SUM range', () => {
        const sheet1 = tab({ A1: '1', A2: '2', A3: '3', A4: '4', A5: '=SUM(A1:A4)', C1: '=A2*10' });
        const changed = moveCells({ sheets: [{ name: 'Sheet1', cells: sheet1 }], sourceIndex: 0, destIndex: 0, source: ['A2'], toRow: 2, toCol: 2 });
        const after = changed.get(0)!;
        expect(after.get('A5')?.raw).toBe('=SUM(A1:A4)');
        expect(after.get('C1')?.raw).toBe('=B2*10');
        expect(after.get('B2')?.raw).toBe('2');
        expect(after.get('A2')?.raw ?? '').toBe('');
        expect(after.get('A5')?.value).toBe('8');
    });

    it('rewrites other tabs and leaves untouched tabs out of the result', () => {
        const sheet1 = tab({ A1: '5', B1: '=A1*2' });
        const sheet2 = tab({ A1: '=Sheet1!A1+1' });
        const sheet3 = tab({ A1: '=A1' });
        const sheets = [{ name: 'Sheet1', cells: sheet1 }, { name: 'Sheet2', cells: sheet2 }, { name: 'Sheet3', cells: sheet3 }];
        const changed = moveCells({ sheets, sourceIndex: 0, destIndex: 0, source: ['A1'], toRow: 4, toCol: 1 });
        expect([...changed.keys()].sort()).toEqual([0, 1]);
        expect(changed.get(0)!.get('B1')?.raw).toBe('=A4*2');
        expect(changed.get(1)!.get('A1')?.raw).toBe('=Sheet1!A4+1');
        expect(changed.get(1)!.get('A1')?.value).toBe('6');
        expect(sheet2.get('A1')?.raw).toBe('=Sheet1!A1+1');
    });

    it('a cut pasted onto another tab: the cells leave, and both ends keep reading the same cells', () => {
        const sheet1 = tab({ A1: '3', A2: '4', B1: '=A2*2', C1: '=A1+A2' });
        const sheet2 = tab({ A1: '100' });
        rebuildFormulaGraph(sheet1);
        const sheets = [{ name: 'Sheet1', cells: sheet1 }, { name: 'Sheet 2', cells: sheet2 }];
        const changed = moveCells({ sheets, sourceIndex: 0, destIndex: 1, source: ['C1'], toRow: 5, toCol: 1 });
        // C1 moved to Sheet 2!A5: its references still name Sheet1.
        expect(changed.get(1)!.get('A5')?.raw).toBe('=Sheet1!A1+Sheet1!A2');
        expect(changed.get(1)!.get('A5')?.value).toBe('7');
        expect(changed.get(0)!.has('C1')).toBe(false);

        const second = moveCells({ sheets, sourceIndex: 0, destIndex: 1, source: ['A2'], toRow: 2, toCol: 2 });
        expect(second.get(0)!.get('B1')?.raw).toBe("='Sheet 2'!B2*2");
        expect(second.get(0)!.get('B1')?.value).toBe('8');
        expect(second.get(1)!.get('B2')?.raw).toBe('4');
    });

    it('a formula that names its own tab, and a stale edit flag, both end up showing a value', () => {
        const sheet1 = tab({ A6: '2' });
        const beta = tab({ A1: "='Sheet 1'!A6*3" });
        beta.set('A1', { ...beta.get('A1')!, edit: true });
        const sheets = [{ name: 'Sheet 1', cells: sheet1 }, { name: 'Beta', cells: beta }];
        const changed = moveCells({ sheets, sourceIndex: 0, destIndex: 1, source: ['A6'], toRow: 2, toCol: 2 });
        const a1 = changed.get(1)!.get('A1');
        expect(a1?.raw).toBe('=Beta!B2*3');
        expect(a1?.value).toBe('6');
        expect(a1?.edit).toBe(false);
    });
});
