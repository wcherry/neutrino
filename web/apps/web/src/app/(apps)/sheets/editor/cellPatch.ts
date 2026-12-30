/**
 * cellPatch.ts — small patch helpers for the cell Map.
 *
 * Instead of cloning the entire Map for every edit, we represent mutations as
 * a lightweight patch: a plain object keyed by cell ID.  Applying a patch
 * creates a new Map that shares all unchanged entries and only replaces /
 * inserts the cells listed in the patch.
 *
 * This reduces per-keystroke allocation from O(totalCells) to O(changedCells).
 */

import type { CellProps } from './types';

/** A patch is a plain-object map of cellId → new cell state (or undefined to delete). */
export type CellPatch = Record<string, CellProps | undefined>;

/**
 * Apply a patch to an existing data Map, returning a new Map reference.
 * Only the cells listed in the patch are updated; everything else is shared.
 *
 * This is O(changedCells) rather than O(allCells).
 */
export function applyPatch(
    base: Map<string, CellProps>,
    patch: CellPatch,
): Map<string, CellProps> {
    const next = new Map(base);
    for (const [id, cell] of Object.entries(patch)) {
        if (cell === undefined) {
            next.delete(id);
        } else {
            next.set(id, cell);
        }
    }
    return next;
}
