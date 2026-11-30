// Pure (no React) column AutoComplete, as Excel does it: typing text into a
// cell offers to finish it with a value already entered in the same column.
// It completes only when exactly one distinct value fits, so typing "Ap" above
// "Apple" and "Apricot" offers nothing until the next letter decides it.

import type { CellProps } from './types';
import { parseCellId } from './utils';

/** Text that is a number, a date-like value or a formula is never completed. */
function completable(text: string): boolean {
    const t = text.trim();
    return t !== '' && !t.startsWith('=') && isNaN(Number(t)) && !/^[\d\s/.:-]+$/.test(t);
}

/**
 * The value `typed` would complete to in `cellId`'s column, or null. Compares
 * without case, returns the stored value as written, and ignores formulas and
 * the cell being typed into.
 */
export function columnCompletion(data: Map<string, CellProps>, cellId: string, typed: string): string | null {
    if (!completable(typed)) return null;
    const own = parseCellId(cellId);
    if (!own) return null;
    const prefix = typed.toLowerCase();
    let match: string | null = null;
    for (const [id, cell] of data) {
        if (id === cellId) continue;
        const raw = cell.raw;
        if (!raw || raw.length <= typed.length || raw.startsWith('=')) continue;
        if (raw.slice(0, typed.length).toLowerCase() !== prefix) continue;
        const p = parseCellId(id);
        if (!p || p.col !== own.col) continue;
        if (match === null) match = raw;
        else if (match.toLowerCase() !== raw.toLowerCase()) return null;
    }
    return match === null ? null : typed + match.slice(typed.length);
}
