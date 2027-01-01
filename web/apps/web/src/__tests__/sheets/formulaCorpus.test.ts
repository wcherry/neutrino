/**
 * The workbooks that the web, iOS and Android have to agree on
 * (specs/sheet-formulas), calculated by the web's source and by the bundle the
 * phones run.
 *
 * `UPDATE_CORPUS=1` writes down what the web gives. Read the difference before
 * you commit it: the file is what the other two are held to.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import * as source from '../../app/(apps)/sheets/editor/phoneEngine';

type Values = Record<string, Record<string, string>>;
interface State { expect: Values; uncalculated?: Record<string, string[]> }
interface Case extends State {
    about: string;
    sheets: { name: string; cells: Record<string, [string, string]> }[];
    edits?: ({ change: Record<string, Record<string, string | [string, string]>> } & State)[];
}

const spec = resolve(__dirname, '../../../../../../specs/sheet-formulas');
const context = vm.createContext({});
vm.runInContext(readFileSync(`${spec}/engine.js`, 'utf8'), context);
const bundle = vm.runInContext('NeutrinoFormulas', context) as typeof source;

/** What an app shows after opening the workbook and after each edit: every formula, and what is flagged. */
function run(engine: typeof source, { sheets, edits = [] }: Case): State[] {
    const cells = sheets.map(sheet => structuredClone(sheet.cells));
    const state = (answer: string): State => {
        const { values, uncalculated } = JSON.parse(answer) as { values: Record<string, string>[]; uncalculated: string[][] };
        values.forEach((changed, i) => Object.entries(changed).forEach(([id, value]) => { cells[i][id] = [cells[i][id]?.[0] ?? '', value]; }));
        const flagged = sheets.flatMap(({ name }, i) => (uncalculated[i].length ? [[name, [...uncalculated[i]].sort()] as const] : []));
        return {
            expect: Object.fromEntries(sheets.map(({ name }, i) => [name, Object.fromEntries(
                Object.entries(cells[i]).filter(([, [raw]]) => raw.startsWith('=')).map(([id, [, value]]) => [id, value]))])),
            ...(flagged.length ? { uncalculated: Object.fromEntries(flagged) } : {}),
        };
    };
    return [state(engine.open(JSON.stringify({ sheets }))), ...edits.map(({ change }) => {
        const byPosition = sheets.map(({ name }) => change[name] ?? {});
        byPosition.forEach((changed, i) => Object.entries(changed).forEach(([id, now]) => { cells[i][id] = typeof now === 'string' ? [now, ''] : now; }));
        return state(engine.edit(JSON.stringify(byPosition)));
    })];
}

it('the bundle is built from the source as it is now', () => {
    const { status, stderr } = spawnSync(process.execPath, [resolve(__dirname, '../../../../../scripts/build-formula-engine.mjs'), '--check'], { encoding: 'utf8' });
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
});

describe.each(readdirSync(`${spec}/corpus`))('%s', file => {
    const path = `${spec}/corpus/${file}`;
    const read = () => JSON.parse(readFileSync(path, 'utf8')) as Case;

    if (process.env.UPDATE_CORPUS) {
        const { about, sheets, edits = [] } = read();
        const [opened, ...edited] = run(source, { about, sheets, edits } as Case);
        const updated = { about, sheets, ...opened, ...(edits.length ? { edits: edits.map(({ change }, i) => ({ change, ...edited[i] })) } : {}) };
        writeFileSync(path, `${JSON.stringify(updated, null, 1)}\n`);
    }

    it.each([['the web', source], ['the bundle', bundle]])('comes out as written down in %s', (_, engine) => {
        const { edits = [], ...opened } = read();
        const strip = ({ expect: values, uncalculated }: State) => ({ values, uncalculated });
        expect(run(engine, { ...opened, edits }).map(strip)).toEqual([opened, ...edits].map(strip));
    });
});
