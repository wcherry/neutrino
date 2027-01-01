/**
 * `useSheets`: a tab's cells, charts and the rest stay with it, whatever is done to the tabs. They used
 * to be separate lists, and only the cells followed when a tab was moved, deleted or duplicated.
 */
import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useRef, useState } from 'react';
import { useSheets, type SheetPart } from '../../app/(apps)/sheets/editor/hooks/useSheets';
import type { CellProps } from '../../app/(apps)/sheets/editor/types';

function usePart<T>(blank: () => T): SheetPart<T> {
  const [value, set] = useState(blank);
  const current = useRef(value);
  const all = useRef([value]);
  return { all, current, value, set, blank };
}

const cells = (raw: string) => new Map([['A1', { id: 'A1', raw, value: raw } as CellProps]]);

/** Tabs One, Two and Three, each with its name in A1 and as its only chart. The last is on screen. */
function setup() {
  const reset = vi.fn();
  const { result } = renderHook(() => {
    const data = usePart<Map<string, CellProps>>(() => new Map());
    const charts = usePart<string[]>(() => []);
    return { data, charts, sheets: useSheets({ cells: data, parts: [charts], activeSheetIndexRef: useRef(0), resetHistoryAndSelection: reset }) };
  });
  act(() => result.current.sheets.replaceTabs(['One', 'Two', 'Three'].map((name) => ({ name, color: null, values: [cells(name), [name]] }))));
  act(() => result.current.sheets.switchSheet(2));
  const shown = () => ({ cell: result.current.data.value.get('A1')?.raw, charts: result.current.charts.value });
  const everyTab = () => {
    const { sheets, data, charts } = result.current;
    sheets.flushActiveSheet();
    return sheets.sheetNames.map((name, i) => [name, data.all.current[i].get('A1')?.raw, ...charts.all.current[i]]);
  };
  return { result, reset, shown, everyTab };
}

describe('useSheets', () => {
  it('shows each tab its own', () => {
    const { result, shown } = setup();
    expect(shown()).toEqual({ cell: 'Three', charts: ['Three'] });
    act(() => result.current.charts.set(['Three', 'new']));
    act(() => result.current.sheets.switchSheet(0));
    expect(shown()).toEqual({ cell: 'One', charts: ['One'] });
    act(() => result.current.sheets.switchSheet(2));
    expect(shown()).toEqual({ cell: 'Three', charts: ['Three', 'new'] });
  });

  it('moves a tab with everything on it, and keeps the one on screen', () => {
    const { result, shown, everyTab, reset } = setup();
    reset.mockClear();
    act(() => result.current.sheets.moveSheet(2, 'left'));
    expect(everyTab()).toEqual([['One', 'One', 'One'], ['Three', 'Three', 'Three'], ['Two', 'Two', 'Two']]);
    expect(result.current.sheets.activeSheetIndex).toBe(1);
    expect(shown().cell).toBe('Three');
    expect(reset).not.toHaveBeenCalled();
    act(() => result.current.sheets.moveSheet(0, 'left'));
    expect(everyTab()[0][0]).toBe('One');
  });

  it('deletes a tab with everything on it', () => {
    const { result, shown, everyTab } = setup();
    act(() => result.current.sheets.deleteSheet(0));
    expect(everyTab()).toEqual([['Two', 'Two', 'Two'], ['Three', 'Three', 'Three']]);
    expect(shown()).toEqual({ cell: 'Three', charts: ['Three'] });
    act(() => result.current.sheets.deleteSheet(1));
    expect(shown()).toEqual({ cell: 'Two', charts: ['Two'] });
    act(() => result.current.sheets.deleteSheet(0));
    expect(everyTab()).toHaveLength(1);
  });

  it('duplicates a tab with everything on it, and the two are then apart', () => {
    const { result, shown, everyTab } = setup();
    act(() => result.current.sheets.duplicateSheet(1));
    expect(shown()).toEqual({ cell: 'Two', charts: ['Two'] });
    act(() => { result.current.charts.set([]); result.current.data.set(cells('changed')); });
    expect(everyTab()).toEqual([
      ['One', 'One', 'One'], ['Two', 'Two', 'Two'], ['Three', 'Three', 'Three'], ['Two (copy)', 'changed'],
    ]);
  });
});
