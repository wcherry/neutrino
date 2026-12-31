/**
 * Bundles the web's formula engine into `specs/sheet-formulas/engine.js`, which
 * the phone apps run as it is (specs/sheet-formulas/README.md).
 *
 *   node web/scripts/build-formula-engine.mjs          write it
 *   node web/scripts/build-formula-engine.mjs --check  fail if it is out of date
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('..', import.meta.url));
const output = fileURLToPath(new URL('../../specs/sheet-formulas/engine.js', import.meta.url));

// Both are here already: esbuild for vitest, TypeScript for the app.
const vitest = createRequire(`${web}package.json`).resolve('vitest/package.json');
const esbuild = createRequire(createRequire(vitest).resolve('vite/package.json'))('esbuild');
const ts = createRequire(`${web}apps/web/package.json`)('typescript');

const { outputFiles } = await esbuild.build({
    entryPoints: [`${web}apps/web/src/app/(apps)/sheets/editor/phoneEngine.ts`],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'NeutrinoFormulas',
    target: 'es2018',
    charset: 'ascii',
    legalComments: 'none',
    plugins: [{
        // The app measures its recalculations with this; a phone has nothing to report to.
        name: 'no-measuring',
        setup(build) {
            build.onResolve({ filter: /^@neutrino\/utils$/ }, () => ({ path: 'utils', namespace: 'stub' }));
            build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const measurePhaseSync = (_, work) => work();' }));
        },
    }],
});

// Rhino, which runs it on Android, has no classes and only some of what came after ES5.
const { outputText } = ts.transpileModule(outputFiles[0].text, {
    compilerOptions: { target: ts.ScriptTarget.ES5, downlevelIteration: true, removeComments: true, module: ts.ModuleKind.None },
});
const missing = `
function __flat(list, f) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
        var item = f ? f(list[i], i, list) : list[i];
        if (Array.isArray(item)) for (var j = 0; j < item.length; j++) out.push(item[j]);
        else out.push(item);
    }
    return out;
}
if (!Array.prototype.flatMap) Object.defineProperty(Array.prototype, 'flatMap', { value: function (f) { return __flat(this, f); } });
if (!Array.prototype.flat) Object.defineProperty(Array.prototype, 'flat', { value: function () { return __flat(this); } });
if (!String.prototype.matchAll) Object.defineProperty(String.prototype, 'matchAll', { value: function (pattern) {
    var found = [], match; pattern.lastIndex = 0;
    while ((match = pattern.exec(this))) found.push(match);
    return found; } });
`;
const bundle = `// Generated from web/apps/web/src/app/(apps)/sheets/editor by web/scripts/build-formula-engine.mjs.\n// Do not edit: change the source, then build it again.\n${missing}${outputText.replace(/^"use strict";\n/, '')}`;

if (!process.argv.includes('--check')) {
    writeFileSync(output, bundle);
    console.log(`${output}: ${(bundle.length / 1024).toFixed(0)} KB`);
} else if (readFileSync(output, 'utf8') !== bundle) {
    console.error('specs/sheet-formulas/engine.js is out of date: run node web/scripts/build-formula-engine.mjs');
    process.exit(1);
}
