/** Bundles web code as one ES5 file, for the phone apps to run as it is: iOS in JavaScriptCore, Android in Rhino. */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('..', import.meta.url));
const root = fileURLToPath(new URL('../..', import.meta.url));

// Both are here already: esbuild for vitest, TypeScript for the app.
const vitest = createRequire(`${web}package.json`).resolve('vitest/package.json');
const esbuild = createRequire(createRequire(vitest).resolve('vite/package.json'))('esbuild');
const ts = createRequire(`${web}apps/web/package.json`)('typescript');

/**
 * Writes `output`, or with `--check` fails if it is out of date.
 *
 * - `entry`: the module whose exports become the global `name`, from `web/`.
 * - `stubs`: packages to replace, with the source to use instead.
 * - `before`: script to run first, for what a phone's engine lacks.
 */
export async function phoneBundle({ entry, name, output, source, script, stubs, before }) {
    const { outputFiles } = await esbuild.build({
        entryPoints: [`${web}${entry}`],
        bundle: true,
        write: false,
        format: 'iife',
        globalName: name,
        target: 'es2018',
        charset: 'ascii',
        legalComments: 'none',
        plugins: [{
            name: 'stubs',
            setup(build) {
                for (const [path, contents] of Object.entries(stubs)) {
                    build.onResolve({ filter: new RegExp(`^${path}$`) }, () => ({ path, namespace: 'stub' }));
                    build.onLoad({ filter: new RegExp(`^${path}$`), namespace: 'stub' }, () => ({ contents }));
                }
            },
        }],
    });

    // Rhino, which runs it on Android, has no classes and only some of what came after ES5.
    const { outputText } = ts.transpileModule(outputFiles[0].text, {
        compilerOptions: { target: ts.ScriptTarget.ES5, downlevelIteration: true, removeComments: true, module: ts.ModuleKind.None },
    });
    const bundle = `// Generated from ${source} by web/scripts/${script}.\n// Do not edit: change the source, then build it again.\n${before}${outputText.replace(/^"use strict";\n/, '')}`;

    if (!process.argv.includes('--check')) {
        writeFileSync(`${root}${output}`, bundle);
        console.log(`${output}: ${(bundle.length / 1024).toFixed(0)} KB`);
    } else if (readFileSync(`${root}${output}`, 'utf8') !== bundle) {
        console.error(`${output} is out of date: run node web/scripts/${script}`);
        process.exit(1);
    }
}
