/**
 * Bundles the web's formula engine into `specs/sheet-formulas/engine.js`, which
 * the phone apps run as it is (specs/sheet-formulas/README.md).
 *
 *   node web/scripts/build-formula-engine.mjs          write it
 *   node web/scripts/build-formula-engine.mjs --check  fail if it is out of date
 */
import { phoneBundle } from './phoneBundle.mjs';

await phoneBundle({
    entry: 'apps/web/src/app/(apps)/sheets/editor/phoneEngine.ts',
    name: 'NeutrinoFormulas',
    output: 'specs/sheet-formulas/engine.js',
    source: 'web/apps/web/src/app/(apps)/sheets/editor',
    script: 'build-formula-engine.mjs',
    // The app measures its recalculations with this; a phone has nothing to report to.
    stubs: { '@neutrino/utils': 'export const measurePhaseSync = (_, work) => work();' },
    before: `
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
`,
});
