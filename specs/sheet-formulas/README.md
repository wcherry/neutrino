# Sheet formulas

The web, iOS and Android calculate formulas with the same code. The source is the web's
(`formula.ts`, `recalculate.ts`, `utils.ts` and `phoneEngine.ts` in
`web/apps/web/src/app/(apps)/sheets/editor/`). `engine.js` is that code bundled as plain ES5, and the
phones run it as it is: iOS in JavaScriptCore, Android in Rhino. Separate implementations would come
to disagree, and the difference would be a wrong number in a shared file.

## Changing the engine

1. Change the web's source.
2. `node web/scripts/build-formula-engine.mjs` writes `engine.js`. A web unit test fails if it is
   out of date.
3. If results change on purpose, `UPDATE_CORPUS=1 pnpm exec vitest run apps/web/src/__tests__/sheets/formulaCorpus.test.ts`
   (from `web/`) writes the new ones into the corpus. Read the difference before you commit it.
4. In each Sheets app, `scripts/sync-formula-engine.sh` copies `engine.js` and `corpus/`. Never edit
   those copies.

Write for ES5 plus `Map`, `Set` and ES6 string methods. The build turns syntax into ES5, but it can't
add what an engine lacks: no `Intl`, no `structuredClone`, no subclass of a built-in type.

## Calling it

The script defines one global, `NeutrinoFormulas`. Both calls take and return JSON text. It holds one
workbook at a time. Sheets are listed in tab order.

- `open({"sheets": [{"name": "Sheet1", "cells": {"A1": ["=B1*2", "4"]}}]})` takes in a workbook, as
  what was typed in each cell and the value saved with it, and calculates all of it.
- `edit([{"B1": "3"}, {}])` changes cells, all at once, and calculates what depends on them. `""`
  empties a cell. Give a formula as `["=SUMPRODUCT(A1:A2)", "13"]` if it has a saved value, as when a
  delete is undone. For anything that moves cells or changes tabs, call `open` again.

Both answer `{"values": [{"A1": "6"}], "uncalculated": [["C4"]]}`:

- `values`: the value of each cell that changed.
- `uncalculated`: formulas that use something this engine doesn't have, and the formulas that read
  them. They keep the result they were saved with, which may be out of date, so an app has to say so.

## The corpus

Each file in `corpus/` is a workbook, what every formula in it comes to, and the same again after each
of a series of edits. All three clients run all of them in their tests. Results that are numbers may
differ by one part in 10¹², because engines round `Math.pow` differently.

The corpus records what the engine does. It isn't a claim that Excel would agree.
