/**
 * Every formula is calculated after what it reads: after an edit, when a workbook
 * opens, and across sheets.
 */
import { describe, expect, it } from 'vitest';
import { computeCell, propagateDeps, recalculate, writeCell } from '../../app/(apps)/sheets/editor/formula';
import { refreshAcrossSheets } from '../../app/(apps)/sheets/editor/recalculate';
import { sheetFileToSheetsData } from '../../app/(apps)/sheets/editor/hooks/sheetFileUtils';
import type { CellProps, SheetFile } from '../../app/(apps)/sheets/editor/types';

type Cells = Map<string, CellProps>;

/** Opens sheets of `{ id: raw }` or `{ id: [raw, saved value] }`. */
function open(sheets: Record<string, Record<string, string | [string, string]>>) {
    const file = {
        sheets: Object.entries(sheets).map(([name, cells]) => ({
            name,
            cells: Object.fromEntries(Object.entries(cells).map(([id, cell]) => {
                const [raw, value] = typeof cell === 'string' ? [cell, cell.startsWith('=') ? 'old' : cell] : cell;
                return [id, { id, raw, value }];
            })),
        })),
    } as SheetFile;
    return sheetFileToSheetsData(file);
}
const values = (cells: Cells, ...ids: string[]) => ids.map(id => cells.get(id)?.value);

function type(cells: Cells, id: string, raw: string) {
    writeCell(id, raw, cells);
    propagateDeps(id, cells, new Set([id]));
}

describe('after an edit', () => {
    it('a cell that depends on the edit in two ways waits for both', () => {
        const [{ data }] = open({ S: { A1: '1', B1: '=A1*2', C1: '=A1*3', D1: '=B1+C1', E1: '=D1+B1' } });
        type(data, 'A1', '10');
        expect(values(data, 'B1', 'C1', 'D1', 'E1')).toEqual(['20', '30', '50', '70']);
    });

    it('cells that change together are all in before anything is calculated', () => {
        const [{ data }] = open({ S: { A1: '1', A2: '2', B1: '=A1', C1: '=A2', D1: '=B1+C1' } });
        writeCell('A1', '10', data);
        writeCell('A2', '20', data);
        // Reads a cell written after it.
        writeCell('E1', '=E2*2', data);
        writeCell('E2', '7', data);
        recalculate(['A1', 'A2', 'E1', 'E2'], data);
        expect(values(data, 'D1', 'E1')).toEqual(['30', '14']);
    });

    it('a formula written by a replace or by somebody else follows what it reads from then on', () => {
        const [{ data }] = open({ S: { A1: '1', A2: '2', B1: '=A1' } });
        writeCell('B1', '=A2', data);
        type(data, 'A2', '9');
        expect(values(data, 'B1')).toEqual(['9']);
        type(data, 'A1', '5');
        expect(values(data, 'B1')).toEqual(['9']);
        expect(data.get('A1')!.dependents).toEqual([]);
    });

    it('goes down a chain longer than the call stack', () => {
        const cells: Record<string, string> = { A1: '1' };
        for (let row = 2; row <= 20_000; row++) cells[`A${row}`] = `=A${row - 1}+1`;
        const [{ data }] = open({ S: cells });
        type(data, 'A1', '5');
        expect(values(data, 'A20000')).toEqual(['20004']);
    });

    it('a cell in lower case is followed too', () => {
        const [{ data }] = open({ S: { A1: '1', B1: '=a1+1' } });
        type(data, 'A1', '5');
        expect(values(data, 'B1')).toEqual(['6']);
    });
});

describe('when a workbook opens', () => {
    it('a formula may read one further on', () => {
        const [{ data }] = open({ S: { A1: '=B1+1', B1: '=C1+1', C1: '5' } });
        expect(values(data, 'A1', 'B1')).toEqual(['7', '6']);
    });

    it('a formula may read a later sheet, which may read it back', () => {
        const [one, two] = open({ One: { A1: "='Two B'!A1+1", B1: '1' }, 'Two B': { A1: '=one!B1+A2', A2: '=1+1' } });
        expect(values(two.data, 'A1')).toEqual(['3']);
        expect(values(one.data, 'A1')).toEqual(['4']);
    });

    it('sheets that read one another in a circle have no value', () => {
        const [one, two] = open({ One: { A1: '=Two!A1+1' }, Two: { A1: '=One!A1', B1: '=2' } });
        expect(values(one.data, 'A1')).toEqual(['#REF!']);
        expect(values(two.data, 'A1', 'B1')).toEqual(['#REF!', '2']);
    });

    it('OFFSET sees the new value of a cell it does not name', () => {
        const [{ data }] = open({ S: { A1: '=OFFSET(B1,1,0)+1', B1: '1', C1: '=2*3', D1: '=A1' } });
        expect(values(data, 'A1', 'D1')).toEqual(['7', '7']);
    });

    it('and after an edit, wherever its cell comes and through another OFFSET', () => {
        const [{ data }] = open({ S: { A1: '=OFFSET(A2,1,0)', B2: '=OFFSET(A2,2,1)', F1: '=OFFSET(F1,0,0)', C3: '=E1*2', D1: '=A1+1', E1: '3' } });
        expect(values(data, 'A1', 'D1')).toEqual(['6', '7']);
        writeCell('E1', '10', data);
        recalculate(['E1'], data);
        expect(values(data, 'A1', 'D1', 'F1')).toEqual(['20', '21', '#REF!']);
        writeCell('C3', '=C3', data);
        recalculate(['C3'], data);
        expect(values(data, 'A1')).toEqual(['#REF!']);
        writeCell('C3', '5', data);
        recalculate(['C3'], data);
        expect(values(data, 'A1', 'D1')).toEqual(['5', '6']);
    });
});

describe('another sheet', () => {
    it('is brought up to date with the one edited, and what reads it in turn', () => {
        const sheets = open({ One: { A1: '1', B1: '=Two!B1' }, Two: { A1: '=One!A1', B1: '=A1*2', C1: '=B1+1' } });
        type(sheets[0].data, 'A1', '10');
        const [one, two] = refreshAcrossSheets(sheets.map(s => s.data), ['One', 'Two']);
        expect(values(two, 'A1', 'B1', 'C1')).toEqual(['10', '20', '21']);
        expect(values(one, 'B1')).toEqual(['20']);
        // The maps on screen are not changed under React.
        expect(values(sheets[1].data, 'A1')).toEqual(['1']);
    });

    it('is left alone when no formula reads across', () => {
        const sheets = open({ One: { A1: '1' }, Two: { A1: '=1+1' } }).map(s => s.data);
        expect(refreshAcrossSheets(sheets, ['One', 'Two'])).toBe(sheets);
    });
});

describe('a formula this engine cannot read', () => {
    it.each(['=SUMPRODUCT(A1:A2,A1:A2)', '=2^A1', '=A1%', '=SUM(A:A)', '=Tax*2', '=SUM({1,2})', '=IFERROR(LAMBDA(1),0)'])(
        '%s keeps the result it was saved with', raw => {
            const [{ data }] = open({ S: { A1: '1', B1: [raw, '42'], C1: '=B1+1' } });
            type(data, 'A1', '5');
            expect(values(data, 'B1', 'C1')).toEqual(['42', '43']);
        });

    it('says so when it is typed, where it used to give 0 or half an answer', () => {
        expect(computeCell('=SUMPRODUCT(A1:A2)', new Map()).value).toBe('#NAME?');
        expect(computeCell('=2^3', new Map()).value).toBe('#NAME?');
    });

    it.each([['=.5*2', '1'], ['=SUM(A2:A1)', '3'], ['=1 +\n 2', '3'], ['=SUM(A1:A2', '3']])('%j is not one', (raw, value) => {
        const [{ data }] = open({ S: { A1: '1', A2: '2' } });
        expect(computeCell(raw, data)).toMatchObject({ value });
        expect(computeCell(raw, data).unsupported).toBeUndefined();
    });
});
