/**
 * A spreadsheet as a stored, live file: `useSheets` and `usePersistence` together, as `SheetEditor`
 * puts them, over a pretend server and a pretend relay. The workbooks are real `.xlsx` packages.
 *
 *   - opening: what is read, and that nothing is shown or written that could not be (issues #43, #157, #265);
 *   - saving: encrypted, complete, and still a template if it was one (issues #127, #169, #235);
 *   - two windows: each other's edits, a file rewritten outside live editing (issues #395, #413).
 *
 * The live document itself has tests in `liveWorkbook.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React, { useRef, useState } from 'react';
import { render, renderHook, act, waitFor, cleanup } from '@testing-library/react';
import JSZip from 'jszip';
import * as XLSX from 'xlsx';

/** Another file for every test: a window that is left saves on its way out. */
let ID = 'file-0';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const XLTX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.template';
const DEK = new Uint8Array(32).fill(6);

/** "Encrypted" is the same bytes behind a marker, so that it can't be taken for a package. */
const MARKER = [0xc1, 0xc2, 0xc3, 0xc4];
const seal = (bytes: Uint8Array) => new Uint8Array([...MARKER, ...bytes]);
const unseal = vi.hoisted(() => (bytes: Uint8Array) => {
  if (bytes[0] !== 0xc1) throw new Error('not ciphertext');
  return bytes.slice(4);
});

const server = vi.hoisted(() => ({
  id: '',
  bytes: new Uint8Array(0) as Uint8Array, version: 1, name: 'Budget.xlsx', mime: '', role: 'owner',
  missing: false, hold: null as Promise<void> | null,
  /** Every body written: what, and with which key and check. */
  writes: [] as { bytes: Uint8Array; name: string; dek: Uint8Array; kind: 'autosave' | 'version' }[],
  reads: 0,
}));

vi.mock('@/lib/api', async () => {
  const { ApiClientError } = await import('@neutrino/api-core');
  const write = (kind: 'autosave' | 'version') => async (
    id: string, bytes: Uint8Array, name: string, dek: Uint8Array, check?: { expectedContentVersion?: number; force?: boolean },
  ) => {
    if (id !== server.id) return { id, contentVersion: 99 };
    if (check?.expectedContentVersion !== undefined && check.expectedContentVersion !== server.version) {
      throw new ApiClientError(409, 'CONTENT_VERSION_CONFLICT', 'changed on the server');
    }
    server.writes.push({ bytes, name, dek, kind });
    server.bytes = new Uint8Array([0xc1, 0xc2, 0xc3, 0xc4, ...bytes]);
    server.version += 1;
    return { id, contentVersion: server.version };
  };
  const autosave = write('autosave');
  const version = write('version');
  return {
    storageApi: {
      getFileInfo: async () => {
        if (server.missing) throw new ApiClientError(404, 'NOT_FOUND', 'File not found');
        return { id: server.id, name: server.name, mimeType: server.mime, contentVersion: server.version, yourRole: server.role, coverThumbnailUrl: 'x' };
      },
    },
    driveReadBytes: async () => {
      server.reads += 1;
      const { bytes } = server;
      await server.hold;
      return bytes;
    },
    driveAutosaveEncryptedBytes: (...a: Parameters<typeof autosave>) => autosave(...a),
    driveCreateEncryptedVersionBytes: (id: string, bytes: Uint8Array, name: string, dek: Uint8Array, _label: undefined, check: object) =>
      version(id, bytes, name, dek, check),
    extractSheetModelText: () => '',
    filesystemApi: { updateFile: vi.fn(() => Promise.resolve()) },
  };
});
vi.mock('@neutrino/e2e-crypto', () => ({ decryptFile: unseal }));
vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'user-1', name: 'Me' }) }));
vi.mock('@/lib/searchIndexUpdate', () => ({ indexOnSave: vi.fn() }));
vi.mock('@/hooks/useDocumentPreview', () => ({ useDocumentPreview: () => ({ saved: vi.fn(), loaded: vi.fn() }) }));
const toast = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('@neutrino/ui', () => ({ useToast: () => toast }));

/** The key this session holds. `resolved` goes off and on while it is looked for. */
const session = vi.hoisted(() => ({ dek: null as Uint8Array | null, resolved: true }));
const dekRef = vi.hoisted(() => ({ get current() { return session.dek; } }));
vi.mock('@/hooks/useEncryptedDocumentContent', () => ({
  useEncryptedDocumentContent: () => ({ dekRef, dekResolved: session.resolved, awaitDek: async () => session.dek }),
}));

/** The relay: passes each window's updates on, and keeps those of the live state it is at. */
const relay = vi.hoisted(() => ({ epoch: -1, log: [] as Uint8Array[], windows: new Set<any>() }));
vi.mock('@/lib/relayClient', () => ({
  relayUrl: () => 'ws://test',
  RelayClient: class {
    seq: number;
    closed = false;
    constructor(private o: any) {
      this.seq = o.since;
      setTimeout(() => {
        if (this.closed) return;
        if (o.epoch < relay.epoch) { o.onSuperseded(); return; }
        if (o.epoch > relay.epoch) {
          relay.epoch = o.epoch;
          relay.log = [];
          for (const w of [...relay.windows]) { relay.windows.delete(w); w.o.onSuperseded(); }
        }
        relay.windows.add(this);
        for (const update of relay.log.slice(this.seq)) o.onUpdate(update, 'other');
        this.seq = relay.log.length;
        o.onStatus('live');
      });
    }
    send(update: Uint8Array) {
      if (this.o.epoch !== relay.epoch) return true;
      relay.log.push(update);
      const seq = relay.log.length;
      // Later, as over a network: never in the middle of something this window is doing.
      setTimeout(() => {
        for (const w of relay.windows) {
          if (w.o.epoch !== this.o.epoch || w.seq >= seq) continue;
          if (w !== this) w.o.onUpdate(update, 'other');
          w.seq = seq;
        }
      });
      return true;
    }
    sendAwareness() {}
    compact() {}
    close() { this.closed = true; relay.windows.delete(this); }
  },
}));

import type { CellProps, SheetFile } from '../../app/(apps)/sheets/editor/types';
import { useCharts } from '../../app/(apps)/sheets/editor/charts/useCharts';
import { useConditionalFormatting } from '../../app/(apps)/sheets/editor/hooks/useConditionalFormatting';
import { useTableRegions } from '../../app/(apps)/sheets/editor/hooks/useTableRegions';
import { useSheets, type SheetPart } from '../../app/(apps)/sheets/editor/hooks/useSheets';
import { usePersistence, type ScreenChange } from '../../app/(apps)/sheets/editor/hooks/usePersistence';
import type { UndoSource } from '../../app/(apps)/sheets/editor/hooks/useHistory';
import { readSheetFile } from '../../app/(apps)/sheets/editor/live/sheetFile';
import { shiftCellMap } from '../../app/(apps)/sheets/editor/structuralShift';
import { writeCell, recalculate } from '../../app/(apps)/sheets/editor/formula';
import { filesystemApi } from '@/lib/api';
import { looksLikeOoxml, packNeutrinoModel, readLiveState, LIVE_STATE_PART, NEUTRINO_MODEL_PART } from '@/lib/ooxmlContainer';
import { readPackageKind } from '@/lib/ooxml/packageKind';
import { readXlsx } from '@/lib/ooxml/xlsx/read';
import { writeXlsx } from '@/lib/ooxml/xlsx/write';

// ---------------------------------------------------------------------------
// The editor, without its screen
// ---------------------------------------------------------------------------

function usePart<T>(blank: () => T): SheetPart<T> {
  const [value, set] = useState(blank);
  const current = useRef(value);
  const all = useRef([value]);
  return { all, current, value, set, blank };
}

function useEditor() {
  const parts = {
    cells: usePart<Map<string, CellProps>>(() => new Map()),
    colWidths: usePart<Map<number, number>>(() => new Map()),
    rowHeights: usePart<Map<number, number>>(() => new Map()),
    charts: useCharts().part,
    formats: useConditionalFormatting().part,
    tables: useTableRegions().part,
  };
  const activeSheetIndexRef = useRef(0);
  const undoRef = useRef<UndoSource | null>(null);
  const [history, setHistory] = useState({ undo: 0, redo: 0 });
  const [changes] = useState<ScreenChange[]>(() => []);
  const sheets = useSheets({
    cells: parts.cells,
    parts: [parts.colWidths, parts.rowHeights, parts.charts, parts.formats, parts.tables],
    activeSheetIndexRef,
    resetHistoryAndSelection: () => undoRef.current?.forget(),
  });
  const persist = usePersistence({
    sheetId: ID, sheets, parts, undoRef, onHistory: setHistory, flushTyping: () => {},
    onRemoteChange: (change) => { changes.push(change); }, presence: () => null,
  });
  return { parts, sheets, persist, undoRef, history, changes };
}

const mount = () => renderHook(() => useEditor());
type Editor = ReturnType<typeof mount>;

const settle = (ms = 0) => act(async () => { await new Promise((r) => { setTimeout(r, ms); }); });
const opened = (e: Editor) => waitFor(() => expect(e.result.current.persist.contentLoaded).toBe(true));
async function open(): Promise<Editor> {
  const editor = mount();
  await opened(editor);
  await settle();
  return editor;
}

const value = (e: Editor, id: string) => e.result.current.parts.cells.value.get(id)?.value ?? '';
const raw = (e: Editor, id: string) => e.result.current.parts.cells.value.get(id)?.raw ?? '';

function enter(e: Editor, id: string, text: string) {
  act(() => {
    const { parts, sheets, undoRef } = e.result.current;
    undoRef.current!.mark();
    parts.cells.set((prev) => {
      const next = new Map(prev);
      const refs = sheets.sheetNamesRef.current.map((name, i) => ({
        name, data: i === sheets.activeSheetIndexRef.current ? next : sheets.sheetsDataRef.current[i],
      }));
      writeCell(id, text, next, refs);
      recalculate([id], next, refs);
      return next;
    });
  });
}

/** Text in a cell that is still being typed. */
function type(e: Editor, id: string, text: string) {
  act(() => e.result.current.parts.cells.set((prev) => new Map(prev).set(id, { ...(prev.get(id) ?? { id }), id, raw: text, edit: true } as CellProps)));
}

const save = (e: Editor) => act(() => e.result.current.persist.save());
const lastWrite = () => server.writes.at(-1)!;

/** Something that knows nothing of live editing writes the file: a phone. */
async function writeElsewhere(cells: Record<string, string>) {
  const bytes = await writeXlsx({
    sheets: [{ name: 'Q1', cells: Object.fromEntries(Object.entries(cells).map(([id, text]) => [id, { id, raw: text, value: text }])) }],
  } as unknown as SheetFile);
  server.bytes = seal(bytes);
  server.version += 1;
}

const MODEL = {
  sheets: [{
    name: 'Q1',
    color: '#ff0000',
    cells: { A1: { id: 'A1', raw: '7', value: '7', cellStyle: { backgroundColor: '#00ff00' } } },
    colWidths: { '1': 240 },
    rowHeights: { '1': 44 },
    conditionalFormats: [{
      id: 'cf-0-0',
      range: 'A1:A9',
      rule: { kind: 'singleColor', condition: 'greaterThan', value: '5', format: { color: '#111111' } },
    }],
  }],
} as unknown as SheetFile;

/** A workbook from another tool, with a tab name nothing here would invent. */
function foreignWorkbook(): Uint8Array {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['from', 'excel']]), 'FromWorkbook');
  return new Uint8Array(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer);
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.setItem('access_token', 'token');
  Object.assign(session, { dek: DEK, resolved: true });
  Object.assign(relay, { epoch: -1, log: [], windows: new Set() });
  ID = `file-${Math.random()}`;
  Object.assign(server, { id: ID, bytes: seal(await writeXlsx(MODEL)), version: 1, name: 'Budget.xlsx', mime: XLSX_MIME, role: 'owner', missing: false, hold: null, writes: [], reads: 0 });
});

afterEach(async () => {
  cleanup();
  await new Promise((r) => { setTimeout(r); });
  localStorage.clear();
});

// ---------------------------------------------------------------------------

describe('opening a spreadsheet', () => {
  it('brings back everything Neutrino wrote, and writes nothing', async () => {
    const e = await open();
    const { sheets, parts, persist } = e.result.current;
    expect(sheets.sheetNames).toEqual(['Q1']);
    expect(sheets.sheetColors).toEqual(['#ff0000']);
    expect(parts.cells.value.get('A1')).toMatchObject({ raw: '7', value: '7', cellStyle: { backgroundColor: '#00ff00' } });
    expect(parts.colWidths.value).toEqual(new Map([[1, 240]]));
    expect(parts.rowHeights.value).toEqual(new Map([[1, 44]]));
    expect(parts.formats.value).toEqual([expect.objectContaining({ range: 'A1:A9' })]);
    expect(persist.title).toBe('Budget');
    await save(e);
    expect(server.writes).toEqual([]);
  });

  it('reads a workbook from somewhere else, and stores an unencrypted one encrypted', async () => {
    server.bytes = foreignWorkbook();
    const e = await open();
    expect(e.result.current.sheets.sheetNames).toEqual(['FromWorkbook']);
    await waitFor(() => expect(server.writes).toHaveLength(1));
    expect(lastWrite().dek).toBe(DEK);
  });

  it('prefers the model part of a package saved before the workbook was complete', async () => {
    server.bytes = seal(await packNeutrinoModel(foreignWorkbook(), 'sheets', JSON.stringify(MODEL)));
    expect((await open()).result.current.sheets.sheetNames).toEqual(['Q1']);
  });

  it('shows nothing and reads nothing into the grid without the key, until it comes', async () => {
    session.dek = null;
    const e = mount();
    await waitFor(() => expect(server.reads).toBe(1));
    await settle(20);
    expect(e.result.current.persist.contentLoaded).toBe(false);
    expect(e.result.current.parts.cells.value.size).toBe(0);
    await act(async () => { await e.result.current.persist.save(); await e.result.current.persist.manualSave(); });
    expect(server.writes).toEqual([]);
    // Unlocking says so itself; a message about a broken file would be wrong.
    expect(toast.error).not.toHaveBeenCalled();

    session.resolved = false;
    e.rerender();
    Object.assign(session, { dek: DEK, resolved: true });
    e.rerender();
    await opened(e);
    expect(value(e, 'A1')).toBe('7');
  });

  it.each([
    ['is not there', () => { server.missing = true; }],
    ['is not a workbook', () => { server.bytes = seal(new Uint8Array([0x50, 0x4b, 3, 4, 9, 9])); }],
    ['was encrypted with another key', () => { server.bytes = new Uint8Array([1, 2, 3, 4, 5]); }],
  ])('says so when the file %s, and writes nothing', async (_, breakIt) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    breakIt();
    const e = mount();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await act(async () => { await e.result.current.persist.save(); await e.result.current.persist.manualSave(); });
    expect(e.result.current.persist.contentLoaded).toBe(false);
    expect(server.writes).toEqual([]);
  });

  it('writes nothing over a workbook that is still being downloaded', async () => {
    let release = () => {};
    server.hold = new Promise((resolve) => { release = resolve; });
    const e = mount();
    await waitFor(() => expect(server.reads).toBe(1));
    enter(e, 'B2', 'too early');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await act(async () => { await e.result.current.persist.save(); await e.result.current.persist.manualSave(); });
    e.unmount();
    release();
    await settle(20);
    expect(server.writes).toEqual([]);
  });

  it('gives a new spreadsheet its first body, without a warning while its key is made', async () => {
    server.bytes = new Uint8Array(0);
    session.dek = null;
    const e = await open();
    expect(server.writes).toEqual([]);
    session.resolved = false;
    e.rerender();
    Object.assign(session, { dek: DEK, resolved: true });
    e.rerender();
    await waitFor(() => expect(server.writes).toHaveLength(1), { timeout: 4_000 });
    expect(await readPackageKind(lastWrite().bytes, 'sheets')).toBe('document');
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('writes nothing for a viewer', async () => {
    server.role = 'viewer';
    const e = await open();
    expect(e.result.current.persist.canEdit).toBe(false);
    enter(e, 'A1', '8');
    await save(e);
    expect(server.writes).toEqual([]);
  });
});

describe('saving a spreadsheet', () => {
  it('writes an encrypted workbook with the live state in it, and no second copy of the model', async () => {
    const e = await open();
    enter(e, 'B1', '=A1*2');
    expect(e.result.current.persist.saveState).toBe('unsaved');
    await save(e);
    expect(e.result.current.persist.saveState).toBe('saved');
    expect(lastWrite()).toMatchObject({ name: 'Budget.xlsx', kind: 'autosave' });
    expect(lastWrite().dek).toBe(DEK);
    const zip = await JSZip.loadAsync(lastWrite().bytes);
    expect(zip.file('xl/worksheets/sheet1.xml')).not.toBeNull();
    expect(zip.file(LIVE_STATE_PART)).not.toBeNull();
    expect(zip.file(NEUTRINO_MODEL_PART)).toBeNull();
    // What any other program reads.
    const { sheets } = await readXlsx(lastWrite().bytes);
    expect(sheets[0]).toMatchObject({ name: 'Q1', color: '#ff0000', cells: { A1: { raw: '7' }, B1: { raw: '=A1*2', value: '14' } } });

    const again = await open();
    expect([raw(again, 'B1'), value(again, 'B1')]).toEqual(['=A1*2', '14']);
    expect(again.result.current.parts.colWidths.value).toEqual(new Map([[1, 240]]));
  });

  it('keeps what it does not understand', async () => {
    const zip = await JSZip.loadAsync(await writeXlsx(MODEL));
    zip.file('xl/pivotTables/pivotTable1.xml', '<pivotTableDefinition/>');
    server.bytes = seal(await zip.generateAsync({ type: 'uint8array' }));
    const e = await open();
    enter(e, 'B1', 'x');
    await save(e);
    expect(await (await JSZip.loadAsync(lastWrite().bytes)).file('xl/pivotTables/pivotTable1.xml')!.async('string')).toBe('<pivotTableDefinition/>');
  });

  it('keeps a version when asked to, though nothing changed', async () => {
    const e = await open();
    await act(() => e.result.current.persist.manualSave());
    expect(lastWrite().kind).toBe('version');
    // Not taken for somebody else's at the next save.
    enter(e, 'B1', 'x');
    await save(e);
    expect(server.writes.map((w) => w.kind)).toEqual(['version', 'autosave']);
    expect(e.result.current.persist.versionGuard.hasConflict).toBe(false);
  });

  it('writes nothing once the key is locked away, and says how to get it back', async () => {
    const e = await open();
    session.dek = null;
    enter(e, 'B1', 'x');
    await save(e);
    await act(() => e.result.current.persist.manualSave());
    expect(server.writes).toEqual([]);
    expect(toast.warning).toHaveBeenCalledTimes(2);
    const { getByRole } = render(React.createElement(React.Fragment, null, toast.warning.mock.calls[0][0] as React.ReactNode));
    expect(getByRole('link')).toHaveAttribute('href', '/settings?tab=security');
  });

  it.each([
    ['Budget.xltx', XLTX_MIME, 'template'],
    ['Budget.xltx', 'application/octet-stream', 'template'],
    ['Budget.xlsx', XLSX_MIME, 'document'],
  ])('saves %s (%s) as a %s', async (name, mime, kind) => {
    Object.assign(server, { name, mime });
    const e = await open();
    enter(e, 'B1', 'x');
    await save(e);
    expect(e.result.current.persist.isTemplate).toBe(kind === 'template');
    expect(lastWrite().name).toBe(name);
    expect(await readPackageKind(lastWrite().bytes, 'sheets')).toBe(kind);
  });

  it('builds a template from a workbook, without its live state', async () => {
    const bytes = await (await open()).result.current.persist.buildPackage('template');
    expect(await readPackageKind(bytes, 'sheets')).toBe('template');
    expect(await readLiveState(bytes)).toBeNull();
  });

  it.each([['Budget.xlsx', XLSX_MIME, 'Plan.xlsx'], ['Budget.xltx', XLTX_MIME, 'Plan.xltx']])(
    'renames %s with its extension, and needs no key for it', async (name, mime, renamed) => {
      Object.assign(server, { name, mime });
      const e = await open();
      session.dek = null;
      const el = document.createElement('div');
      el.innerHTML = 'Plan';
      await act(() => e.result.current.persist.updateTitle({ currentTarget: el } as unknown as React.FocusEvent<HTMLElement>));
      expect(filesystemApi.updateFile).toHaveBeenCalledWith(ID, { name: renamed });
      expect(toast.warning).not.toHaveBeenCalled();
    });
});

describe('two windows', () => {
  const sent = () => settle(1_100);

  it('have each other\'s edits, calculated, and both save', async () => {
    const [a, b] = [await open(), await open()];
    enter(a, 'B1', '=A1*2');
    enter(b, 'A1', '10');
    await sent();
    for (const e of [a, b]) expect([value(e, 'A1'), value(e, 'B1')]).toEqual(['10', '20']);
    await save(a);
    await save(b);
    expect(toast.error).not.toHaveBeenCalled();
    for (const e of [a, b]) expect(e.result.current.persist.versionGuard.hasConflict).toBe(false);
    const { sheets } = await readXlsx(lastWrite().bytes);
    expect(sheets[0].cells).toMatchObject({ A1: { raw: '10' }, B1: { raw: '=A1*2', value: '20' } });
  });

  it('keep what is being typed, and where, when the rows above it move', async () => {
    const [a, b] = [await open(), await open()];
    enter(a, 'A3', 'old');
    await sent();
    type(b, 'A3', 'half-ty');
    act(() => {
      // As the editor inserts a row: in the shared document, then on screen.
      const { persist, parts } = a.result.current;
      persist.sync();
      persist.structure('rows', { insertAt: 1, count: 1 });
      parts.cells.set((prev) => shiftCellMap(prev, 'row', 'insert', 1));
    });
    await sent();
    expect(b.result.current.changes.at(-1)!.moved!('A3')).toBe('A4');
    expect(b.result.current.parts.cells.value.get('A4')).toMatchObject({ raw: 'half-ty', edit: true });
    expect(raw(b, 'A3')).toBe('');
  });

  it('keep their own undo', async () => {
    const [a, b] = [await open(), await open()];
    enter(a, 'B1', 'mine');
    enter(b, 'C1', 'theirs');
    await sent();
    act(() => a.result.current.undoRef.current!.undo());
    await sent();
    for (const e of [a, b]) expect([raw(e, 'B1'), raw(e, 'C1')]).toEqual(['', 'theirs']);
    expect(a.result.current.history).toEqual({ undo: 0, redo: 1 });
  });

  it('share tabs, with a tab\'s formatting following it', async () => {
    const [a, b] = [await open(), await open()];
    act(() => a.result.current.sheets.addSheet());
    enter(a, 'A1', '=\'Q1\'!A1+1');
    act(() => a.result.current.sheets.moveSheet(1, 'left'));
    await sent();
    expect(b.result.current.sheets.sheetNames).toEqual(['Sheet 2', 'Q1']);
    // Still looking at the tab it had on screen.
    expect(b.result.current.sheets.activeSheetIndex).toBe(1);
    expect(b.result.current.parts.formats.value).toHaveLength(1);
    act(() => b.result.current.sheets.switchSheet(0));
    expect(value(b, 'A1')).toBe('8');
    expect(b.result.current.parts.formats.value).toEqual([]);
    act(() => b.result.current.sheets.deleteSheet(1));
    await sent();
    expect(a.result.current.sheets.sheetNames).toEqual(['Sheet 2']);
  });

  it('both move to a file a phone wrote, and lose nothing entered meanwhile', async () => {
    const [a, b] = [await open(), await open()];
    enter(a, 'A5', 'saved');
    await sent();
    await save(a);
    await writeElsewhere({ A1: '100', A5: 'saved', A6: 'phone' });
    enter(a, 'B1', '=A1*2');
    await save(a);
    enter(b, 'B2', 'b');
    for (const e of [a, b]) {
      await waitFor(() => expect(['A1', 'A5', 'A6', 'B1', 'B2'].map((id) => value(e, id))).toEqual(['100', 'saved', 'phone', '200', 'b']), { timeout: 5_000 });
      expect(e.result.current.persist.versionGuard.hasConflict).toBe(false);
    }
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('ask only when the newer file can\'t be read', async () => {
    const a = await open();
    server.bytes = new Uint8Array([9, 9, 9, 9]);
    server.version += 1;
    enter(a, 'B1', 'mine');
    await save(a);
    expect(a.result.current.persist.versionGuard.hasConflict).toBe(true);
    expect(server.writes).toEqual([]);
    act(() => a.result.current.persist.versionGuard.keepMine());
    await save(a);
    expect((await readXlsx(lastWrite().bytes)).sheets[0].cells.B1.raw).toBe('mine');
  });
});

describe('edits this device kept before spreadsheets were edited live', () => {
  it('open as a copy of their own, that is never merged by itself', async () => {
    const kept = await writeXlsx({ sheets: [{ name: 'Q1', cells: { A1: { id: 'A1', raw: 'kept here', value: 'kept here' } } }] } as unknown as SheetFile);
    const info = { id: ID, name: server.name, mimeType: XLSX_MIME, contentVersion: 4, yourRole: 'owner' };
    const file = await readSheetFile(ID, DEK, {
      info: async () => info, bytes: async () => server.bytes, unsent: { bytes: seal(kept) },
    } as never);
    expect(file).toMatchObject({ detached: true, epoch: 5, seq: 0 });
    expect(file.workbook!.book.views()[0].cells.get('A1')!.raw).toBe('kept here');
    expect(looksLikeOoxml(file.workbook!.stored!)).toBe(true);
  });
});
