'use client';

import React, { useMemo, useState } from 'react';
import type { CellProps } from './types';
import { numToAlpha } from './utils';
import { boundsToRange, type RectBounds } from './structuralShift';
import { looksLikeHeader, type SortKey } from './sortRange';
import styles from './page.module.css';

interface SortRangeDialogProps {
    data: Map<string, CellProps>;
    bounds: RectBounds;
    /** 1-based column to sort by first, when the dialog was opened from a column. */
    initialColumn?: number;
    /** Sorts, returning an error to show, or null once it is done. */
    onApply: (bounds: RectBounds, keys: SortKey[], hasHeader: boolean) => string | null;
    onClose: () => void;
}

const selectStyle: React.CSSProperties = {
    padding: '5px 8px',
    borderRadius: 'calc(6px * var(--radius-scale))',
    border: '1px solid var(--color-border)',
    fontSize: 13,
    background: 'var(--color-bg)',
    color: 'var(--color-text)',
    flex: 1,
    minWidth: 0,
};

type KeyRow = { col: number; ascending: boolean };

export function SortRangeDialog({ data, bounds, initialColumn, onApply, onClose }: SortRangeDialogProps) {
    const [hasHeader, setHasHeader] = useState(() => looksLikeHeader(data, bounds));
    const firstColumn = initialColumn && initialColumn >= bounds.minC && initialColumn <= bounds.maxC
        ? initialColumn
        : bounds.minC;
    const [keys, setKeys] = useState<KeyRow[]>([{ col: firstColumn, ascending: true }]);
    const [error, setError] = useState<string | null>(null);

    const columns = useMemo(() => {
        const out: { col: number; label: string }[] = [];
        for (let c = bounds.minC; c <= bounds.maxC; c++) {
            const letter = numToAlpha(c);
            const header = hasHeader ? String(data.get(`${letter}${bounds.minR}`)?.value ?? '').trim() : '';
            out.push({ col: c, label: header ? `${header} (column ${letter})` : `Column ${letter}` });
        }
        return out;
    }, [data, bounds, hasHeader]);

    const updateKey = (i: number, patch: Partial<KeyRow>) =>
        setKeys(prev => prev.map((k, j) => (j === i ? { ...k, ...patch } : k)));

    const apply = () => {
        const result = onApply(bounds, keys, hasHeader);
        if (result) setError(result);
        else onClose();
    };

    return (
        <div
            className={styles.dialogOverlay}
            onClick={e => { if (e.target === e.currentTarget) onClose(); }}
        >
            <div
                className={styles.dialogBox}
                style={{ minWidth: 340, maxWidth: 440 }}
                role="dialog"
                aria-label="Sort range"
                onKeyDown={e => { if (e.key === 'Escape') onClose(); }}
            >
                <div className={styles.dialogTitle}>Sort range {boundsToRange(bounds)}</div>

                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}>
                    <input
                        type="checkbox"
                        checked={hasHeader}
                        onChange={e => setHasHeader(e.target.checked)}
                    />
                    Data has a header row
                </label>

                {keys.map((key, i) => (
                    <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                        <span style={{ width: 52, color: 'var(--color-text-secondary)' }}>{i === 0 ? 'Sort by' : 'Then by'}</span>
                        <select
                            aria-label={i === 0 ? 'Sort by column' : `Then by column ${i}`}
                            value={key.col}
                            onChange={e => updateKey(i, { col: Number(e.target.value) })}
                            style={selectStyle}
                        >
                            {columns.map(c => <option key={c.col} value={c.col}>{c.label}</option>)}
                        </select>
                        <select
                            aria-label={i === 0 ? 'Sort order' : `Then by order ${i}`}
                            value={key.ascending ? 'asc' : 'desc'}
                            onChange={e => updateKey(i, { ascending: e.target.value === 'asc' })}
                            style={{ ...selectStyle, flex: '0 0 auto' }}
                        >
                            <option value="asc">A → Z</option>
                            <option value="desc">Z → A</option>
                        </select>
                        {i > 0 && (
                            <button
                                type="button"
                                aria-label={`Remove sort column ${i}`}
                                onClick={() => setKeys(prev => prev.filter((_, j) => j !== i))}
                                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)', padding: 2 }}
                            >
                                ×
                            </button>
                        )}
                    </div>
                ))}

                {keys.length < columns.length && (
                    <button
                        type="button"
                        onClick={() => setKeys(prev => [...prev, { col: columns.find(c => !prev.some(k => k.col === c.col))?.col ?? bounds.minC, ascending: true }])}
                        style={{ alignSelf: 'flex-start', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-accent, var(--palette-blue-50))', padding: 0, fontSize: 12 }}
                    >
                        Add another sort column
                    </button>
                )}

                {error && <div role="alert" style={{ fontSize: 12, color: 'var(--color-danger, #c62828)' }}>{error}</div>}

                <div className={styles.dialogActions}>
                    <button type="button" className={styles.dialogBtnSecondary} onClick={onClose}>
                        Cancel
                    </button>
                    <button type="button" className={styles.dialogBtnPrimary} onClick={apply}>
                        Sort
                    </button>
                </div>
            </div>
        </div>
    );
}
