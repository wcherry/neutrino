'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { CellProps, SheetFile, CFRule, TableRegion } from '../types';
import type { ChartDef } from '../charts/chartTypes';
import {
    driveAutosaveEncryptedBytes, driveCreateEncryptedVersionBytes,
    extractSheetModelText, filesystemApi, storageApi, type FileInfo, type FileItem,
} from '@/lib/api';
import { isContentVersionConflict } from '@neutrino/api-core';
import { useUser } from '@neutrino/auth';
import { useToast } from '@neutrino/ui';
import { saveFile, SavedOnDevice } from '@/lib/offlineFiles';
import { indexOnSave } from '@/lib/searchIndexUpdate';
import { useLiveFile } from '@/hooks/useLiveFile';
import type { UnreadableFile } from '@/lib/liveFile';
import type { LiveStamp } from '@/lib/liveStamp';
import { withOoxmlExtension, stripOoxmlExtension, isTemplateFile } from '@/lib/officeFormats';
import { setPackageKind, type PackageKind } from '@/lib/ooxml/packageKind';
import { writeXlsx } from '@/lib/ooxml/xlsx/write';
import { useDocumentPreview } from '@/hooks/useDocumentPreview';
import type { SaveState } from '@/components/editorChrome/EditorTitle';
import { renderSheetFirstPage, sheetFirstPageSignature } from '../sheetPreview';
import { recalculate, writeCell, type SheetRef } from '../formula';
import { refreshAcrossSheets } from '../recalculate';
import { LiveWorkbook, partsOf, type AxisName, type RemoteChange, type SheetView, type StructuralEdit } from '../live/liveWorkbook';
import { readSheetFile, type OpenedSheet, type SheetMeta } from '../live/sheetFile';
import { evaluateSheetMap, evaluateSheets } from './sheetFileUtils';
import type { UndoSource } from './useHistory';
import type { SheetPart, useSheets } from './useSheets';

/** How long one request may take before it is given up on, and how long to wait before trying it again. */
const SAVE_DEADLINE_MS = 20_000;
const SAVE_RETRY_DELAY_MS = 400;

type Cells = Map<string, CellProps>;

/** Absent in older Safari and in jsdom, where a request takes as long as it takes. */
function abortAfter(ms: number): AbortSignal | undefined {
    return typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(ms) : undefined;
}

function unreadableMessage(err: UnreadableFile): string {
    return err.reason === 'locked'
        ? 'Unlock your encryption key to open this spreadsheet.'
        : 'Failed to open this file for editing';
}

/** What a collaborator's change means for what is on screen besides the cells: the selection, the formula bar. */
export interface ScreenChange {
    /** Where a cell is now, or null if it is gone. */
    moved?: (id: string) => string | null;
    /** The new text of the cells whose text changed, and the old. */
    raw: Map<string, { before: string; now: string }>;
}

/**
 * The spreadsheet as a stored, live file: loading it, saving it, and keeping the editor and the shared
 * document (`live/liveWorkbook.ts`) the same. `useLiveFile` does the saving, sending and merging.
 *
 * The editor's state is the editor's: after every commit `sync` writes what changed into the shared
 * document, and what others do is put into the state by `applyRemote`, at once, so that the two never
 * drift apart.
 */
export function usePersistence({
    sheetId,
    sheets,
    parts,
    undoRef,
    onHistory,
    flushTyping,
    onRemoteChange,
    presence,
}: {
    sheetId: string;
    sheets: ReturnType<typeof useSheets>;
    /** The same ones `useSheets` has. */
    parts: {
        cells: SheetPart<Cells>;
        colWidths: SheetPart<Map<number, number>>;
        rowHeights: SheetPart<Map<number, number>>;
        charts: SheetPart<ChartDef[]>;
        formats: SheetPart<CFRule[]>;
        tables: SheetPart<TableRegion[]>;
    };
    undoRef: React.MutableRefObject<UndoSource | null>;
    onHistory: (length: { undo: number; redo: number }) => void;
    /** Put text React has not taken in yet into `parts.cells.current`. */
    flushTyping: () => void;
    onRemoteChange: (change: ScreenChange) => void;
    /** The selected cell, for the others to see. */
    presence: () => string | null;
}) {
    const toast = useToast();
    const currentUser = useUser();
    const [title, setTitle] = useState('Untitled');
    /** The Drive file this spreadsheet is, once it has been read. */
    const fileRef = useRef<FileInfo | null>(null);
    const isTemplateOpen = () => !!fileRef.current && isTemplateFile(fileRef.current.mimeType ?? '', fileRef.current.name);
    const [isTemplate, setIsTemplate] = useState(false);
    const bookRef = useRef<LiveWorkbook | null>(null);
    const epochRef = useRef<number | undefined>(undefined);
    /**
     * The package this spreadsheet was read from, decrypted. Each save hands it to `writeXlsx`, which
     * copies forward the parts nothing here understands — a pivot table, an image, a chart part written
     * by Excel. Without it every autosave would silently delete them.
     */
    const storedPackageRef = useRef<Uint8Array | null>(null);
    /** The model last read or saved: what Drive's picture is drawn from and what search finds. */
    const savedModelRef = useRef<SheetFile | null>(null);
    const preview = useDocumentPreview(sheetId, {
        render: () => renderSheetFirstPage(savedModelRef.current?.sheets[0]),
    });

    const latest = useRef({ sheets, parts, flushTyping, onRemoteChange });
    latest.current = { sheets, parts, flushTyping, onRemoteChange };

    // ── Between the editor and the shared document ───────────────────────────
    /** Every tab as the editor has it. */
    const views = (): SheetView[] => {
        const { sheets: s, parts: p } = latest.current;
        s.flushActiveSheet();
        return s.sheetIdsRef.current.map((id, i) => ({
            id,
            name: s.sheetNamesRef.current[i],
            color: s.sheetColorsRef.current[i] ?? null,
            cells: p.cells.all.current[i],
            colWidths: p.colWidths.all.current[i],
            rowHeights: p.rowHeights.all.current[i],
            charts: p.charts.all.current[i],
            formats: p.formats.all.current[i],
            tables: p.tables.all.current[i],
        }));
    };

    /** Write what changed here into the shared document. `typed`: text still being typed as well. */
    const sync = (typed = false) => {
        const book = bookRef.current;
        if (!book || !live.mayEdit()) return;
        if (typed) latest.current.flushTyping();
        // Half-typed text waits for the next save; there has to be one.
        if (book.write(views(), { typed })) live.touch();
    };

    /** Replace everything in the editor with what `book` holds. */
    const show = (book: LiveWorkbook) => {
        flushSync(() => latest.current.sheets.replaceTabs(book.views().map((v) => ({ id: v.id, name: v.name, color: v.color, values: partsOf(v) }))));
    };

    const applyRemote = (book: LiveWorkbook, change: RemoteChange) => {
        const { sheets: s, parts: p } = latest.current;
        const screen: ScreenChange = { raw: new Map() };
        const refsWith = (i: number, cells: Cells): SheetRef[] =>
            s.sheetNamesRef.current.map((name, j) => ({ name, data: j === i ? cells : p.cells.all.current[j] }));
        flushSync(() => {
            const bookViews = book.views();
            const isNew = (id: string) => !s.sheetIdsRef.current.includes(id);
            const added = bookViews.filter((v) => isNew(v.id));
            if (change.tabs) {
                for (const v of added) evaluateSheetMap(v.cells, bookViews.map((o) => ({ name: o.name, data: o.cells })));
                s.arrange(bookViews.map((v) => ({ id: v.id, name: v.name, color: v.color, values: partsOf(v) })));
            }
            s.flushActiveSheet();
            const active = s.activeSheetIndexRef.current;
            const put = <T,>(part: SheetPart<T>, i: number, next: T | ((prev: T) => T)) => {
                const update = next instanceof Function ? next : () => next;
                part.all.current[i] = update(part.all.current[i]);
                if (i !== active) return;
                part.current.current = part.all.current[i];
                // As an update, not a value: typing React has yet to take in is put under it.
                part.set(update);
            };
            let isElsewhere = false;
            // The tab on screen last: it may read the others.
            const changed = [...change.sheets].map(([id, c]) => ({ i: s.sheetIdsRef.current.indexOf(id), id, c }))
                .filter(({ i, id }) => i >= 0 && !added.some((v) => v.id === id))
                .sort((a, b) => Number(a.i === active) - Number(b.i === active));
            for (const { i, id, c } of changed) {
                const view = bookViews.find((v) => v.id === id)!;
                if (i !== active) isElsewhere = true;
                if (c.moved) {
                    const { cell: at, was } = c.moved;
                    const after = new Map(view.cells);
                    evaluateSheetMap(after, refsWith(i, after));
                    if (i === active) screen.moved = at;
                    put(p.cells, i, (prev) => {
                        const next = new Map(after);
                        for (const cell of prev.values()) {
                            const to = cell.edit ? at(cell.id) : null;
                            if (!to) continue;
                            const isTyped = (cell.raw ?? '') !== (was.get(cell.id)?.raw ?? '');
                            next.set(to, { ...(next.get(to) ?? { id: to }), edit: true, ...(isTyped ? { raw: cell.raw } : {}) });
                        }
                        return next;
                    });
                } else if (c.cells.size > 0) {
                    const cells = [...c.cells].map(([cellId, before]) => ({ id: cellId, before, now: view.cells.get(cellId) }));
                    put(p.cells, i, (prev) => {
                        const next = new Map(prev);
                        const refs = refsWith(i, next);
                        const written: string[] = [];
                        for (const { id: cellId, before, now } of cells) {
                            const more = { cellStyle: now?.cellStyle, colSpan: now?.colSpan, rowSpan: now?.rowSpan, mergeAnchor: now?.mergeAnchor };
                            const cell = next.get(cellId);
                            if (cell?.edit && (cell.raw ?? '') !== before) {
                                // Being typed into here: what is typed is what will count.
                                next.set(cellId, { ...cell, ...more });
                                continue;
                            }
                            writeCell(cellId, now?.raw ?? '', next, refs, more);
                            if (cell?.edit) next.set(cellId, { ...next.get(cellId)!, edit: true });
                            written.push(cellId);
                        }
                        recalculate(written, next, refs);
                        return next;
                    });
                    if (i === active) for (const { id: cellId, before, now } of cells) screen.raw.set(cellId, { before, now: now?.raw ?? '' });
                }
                if (c.other) {
                    put(p.colWidths, i, view.colWidths);
                    put(p.rowHeights, i, view.rowHeights);
                    put(p.charts, i, view.charts);
                    put(p.formats, i, view.formats);
                    put(p.tables, i, view.tables);
                }
            }
            // What the tab on screen reads from the others.
            if (isElsewhere) {
                const fresh = refreshAcrossSheets(p.cells.all.current, s.sheetNamesRef.current)[active];
                if (fresh !== p.cells.all.current[active]) {
                    const values = [...fresh].filter(([id, cell]) => p.cells.all.current[active].get(id)?.value !== cell.value);
                    if (values.length > 0) {
                        put(p.cells, active, (prev) => {
                            const next = new Map(prev);
                            for (const [id, { raw, value }] of values) {
                                const cell = next.get(id);
                                if (cell && cell.raw === raw) next.set(id, { ...cell, value });
                            }
                            return next;
                        });
                    }
                }
            }
            latest.current.onRemoteChange(screen);
        });
    };

    // ── Writing ──────────────────────────────────────────────────────────────
    const serializeModel = (): SheetFile => {
        latest.current.flushTyping();
        const all = views();
        const cellsOf = refreshAcrossSheets(all.map((v) => v.cells), all.map((v) => v.name));
        const some = <T,>(list: T[]) => (list.length > 0 ? list : undefined);
        const sizes = (map: Map<number, number>) => (map.size > 0 ? Object.fromEntries([...map].map(([k, v]) => [String(k), v])) : undefined);
        return {
            sheets: all.map((v, i) => {
                const cells: SheetFile['sheets'][0]['cells'] = {};
                for (const [id, cell] of cellsOf[i]) {
                    cells[id] = { id, raw: cell.raw, value: cell.value, cellStyle: cell.cellStyle,
                        colSpan: cell.colSpan, rowSpan: cell.rowSpan, mergeAnchor: cell.mergeAnchor };
                }
                return {
                    name: v.name, color: v.color ?? undefined, cells, colWidths: sizes(v.colWidths), rowHeights: sizes(v.rowHeights),
                    charts: some(v.charts), conditionalFormats: some(v.formats), tables: some(v.tables),
                };
            }),
        } as SheetFile;
    };

    /**
     * The bytes an `.xlsx` spreadsheet is stored as: a real workbook, which Excel reads too, with the
     * live state beside it when it is this file that is saved rather than a copy.
     */
    const buildXlsxBytes = async (model: SheetFile, kind: PackageKind, stamp?: LiveStamp): Promise<Uint8Array> => {
        const bytes = await writeXlsx(model, storedPackageRef.current ?? undefined, stamp);
        // The writer always produces a workbook; a template (issue #235) is the same package with its
        // main part declared as one, which is what Excel checks against the `.xltx` name.
        return kind === 'template' ? setPackageKind(bytes, 'sheets', 'template') : bytes;
    };

    /** The spreadsheet as it is this moment, and how to pack it. */
    const takePackage = () => {
        sync(true);
        const model = serializeModel();
        const kind: PackageKind = isTemplateOpen() ? 'template' : 'document';
        const name = fileRef.current?.name ?? 'spreadsheet.xlsx';
        return { model, name, pack: (stamp: LiveStamp) => buildXlsxBytes(model, kind, stamp) };
    };

    const announceToSearch = () => {
        if (!savedModelRef.current) return;
        // Search runs against a client-side index, so a spreadsheet the editor never announces is one
        // the user cannot find.
        indexOnSave(currentUser?.id, {
            id: sheetId,
            type: 'spreadsheet',
            title: stripOoxmlExtension(fileRef.current?.name ?? ''),
            content: extractSheetModelText(savedModelRef.current),
        });
    };

    const live = useLiveFile<SheetMeta, OpenedSheet, LiveWorkbook, FileItem>(sheetId, {
        noun: 'spreadsheet',
        unreadableMessage,
        read: (dek, source) => readSheetFile(sheetId, dek, source, epochRef.current),
        currentVersion: async () => (await storageApi.getFileInfo(sheetId)).contentVersion,
        // Read for the epoch that is open, so there is always one when another starts.
        open: (file) => file.workbook!.book,
        onOpen: (book, file) => {
            if (bookRef.current) bookRef.current.onRemote = bookRef.current.onHistory = null;
            bookRef.current = book;
            epochRef.current = file.epoch;
            storedPackageRef.current = file.workbook!.stored;
            show(book);
            book.onRemote = (change) => applyRemote(book, change);
            book.onHistory = onHistory;
            onHistory({ undo: 0, redo: 0 });
        },
        carry: (book, base, mine) => {
            book.carry(base, mine);
            for (const _ of evaluateSheets(book.views().map((v) => ({ name: v.name, data: v.cells })))) { /* all in one go */ }
            show(book);
        },
        settle: (all) => sync(all),
        take: () => {
            const { model, name, pack } = takePackage();
            return async (dek, stamp, check) => {
                const bytes = await pack(stamp);
                const send = () => saveFile(
                    { fileId: sheetId, userId: currentUser?.id, name, dek, check },
                    (onSealed) => driveAutosaveEncryptedBytes(sheetId, bytes, name, dek, check, { signal: abortAfter(SAVE_DEADLINE_MS), onSealed }),
                );
                let saved;
                try {
                    saved = await send();
                } catch (err) {
                    if (isContentVersionConflict(err) || err instanceof SavedOnDevice) throw err;
                    // A body cut short on its way is answered with an error; the same bytes go through a moment later.
                    await new Promise((resolve) => { setTimeout(resolve, SAVE_RETRY_DELAY_MS); });
                    saved = await send();
                }
                savedModelRef.current = model;
                return saved;
            };
        },
        onLoaded: ({ meta, workbook }) => {
            savedModelRef.current = workbook!.file;
            if (workbook!.stored) preview.loaded(sheetFirstPageSignature(workbook!.file.sheets[0]), !!meta.coverThumbnailUrl);
        },
        onSaved: (saved) => {
            preview.saved(sheetFirstPageSignature(savedModelRef.current!.sheets[0]), !!saved?.coverThumbnailUrl);
            announceToSearch();
        },
        presence: () => {
            const { sheetIdsRef, activeSheetIndexRef } = latest.current.sheets;
            return { sheet: sheetIdsRef.current[activeSheetIndexRef.current], cell: presence() };
        },
    });

    const { meta, status, mayEdit, saveAs } = live;
    useLayoutEffect(() => {
        if (!meta) return;
        fileRef.current = meta;
        setIsTemplate(isTemplateOpen());
        setTitle(stripOoxmlExtension(meta.name));
    }, [meta]);

    // After everything the editor commits. Undefined until the first file is open.
    useLayoutEffect(() => {
        // Another tab is about to be shown.
        if (sheets.activeSheetIndex === sheets.activeSheetIndexRef.current) sync();
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [...Object.values(parts).map((p) => p.value), sheets.sheetNames, sheets.sheetColors, sheets.activeSheetIndex]);

    const undoSource = useMemo((): UndoSource => ({
        mark: () => bookRef.current?.mark(),
        undo: () => { if (mayEdit()) { sync(); bookRef.current?.undo(); } },
        redo: () => { if (mayEdit()) { sync(); bookRef.current?.redo(); } },
        forget: () => bookRef.current?.forgetHistory(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }), [mayEdit]);
    undoRef.current = undoSource;

    /**
     * Insert or delete rows or columns of the tab on screen. The caller then shows what the edit did,
     * with the charts this returns, at once (`flushSync`).
     */
    const structure = useCallback((axis: AxisName, edit: StructuralEdit): ChartDef[] => {
        const book = bookRef.current;
        const { sheetIdsRef, activeSheetIndexRef } = latest.current.sheets;
        const id = sheetIdsRef.current[activeSheetIndexRef.current];
        book?.structure(id, axis, edit);
        return book?.views().find((v) => v.id === id)?.charts ?? latest.current.parts.charts.current.current;
    }, []);

    // A locked key says so itself, and unlocking it opens the spreadsheet.
    const loadError = status.state === 'error' && status.cause?.reason !== 'locked' ? status.message : null;
    useEffect(() => {
        if (loadError) toast.error(loadError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [loadError]);

    /** Save now, as a version of its own. */
    const manualSave = () => saveAs(() => {
        const { model, name, pack } = takePackage();
        return async (dek, stamp, check) => {
            const saved = await driveCreateEncryptedVersionBytes(sheetId, await pack(stamp), name, dek, undefined, check);
            savedModelRef.current = model;
            return saved;
        };
    }).then(announceToSearch, () => { /* `useLiveFile` said so */ });

    const updateTitle = async (event: React.FocusEvent<HTMLElement>) => {
        const newTitle = (event.currentTarget as HTMLElement).innerHTML;
        setTitle(newTitle);
        // The extension goes back on: the title is what the user typed, and the file still has to land
        // on disk as a workbook Excel opens.
        const name = withOoxmlExtension(newTitle, 'sheets', { template: isTemplateOpen() });
        if (fileRef.current && name !== fileRef.current.name) {
            fileRef.current = { ...fileRef.current, name };
            await filesystemApi.updateFile(sheetId, { name });
        }
    };

    const saveState: SaveState = live.isOnDevice ? 'device' : live.isSaving ? 'saving' : live.isDirty ? 'unsaved' : 'saved';

    return {
        versionGuard: live.guard,
        fileRef,
        title,
        canEdit: live.canEdit,
        /** Whether the stored content is in the grid yet (issue #265); nothing may edit before it is. */
        contentLoaded: status.state === 'ready',
        fileKey: live.fileKey,
        save: live.save,
        hasUnsaved: live.hasUnsaved,
        saveState,
        manualSave,
        serializeModel,
        updateTitle,
        /** Write what the editor has into the shared document now, before an edit that moves it. */
        sync: () => sync(),
        structure,
        peers: live.peers,
        presenceChanged: live.presenceChanged,
        isTemplate,
        /** The workbook as stored bytes, as a document or as a template (Export as template). */
        buildPackage: (kind: PackageKind) => buildXlsxBytes(serializeModel(), kind),
    };
}
