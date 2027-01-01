'use client';

import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { CellProps, SheetData, SheetFile, CFRule, TableRegion } from '../types';
import type { ChartDef } from '../charts/chartTypes';
import {
    driveAutosaveEncryptedBytes, driveCreateEncryptedVersionBytes,
    extractSheetModelText, filesystemApi, type FileInfo,
} from '@/lib/api';
import { decryptFile } from '@neutrino/e2e-crypto';
import { isContentVersionConflict, isUnreachable } from '@neutrino/api-core';
import { holdOpen, openSource, saveFile, SavedOnDevice } from '@/lib/offlineFiles';
import { useUser } from '@neutrino/auth';
import { indexOnSave } from '@/lib/searchIndexUpdate';
import { useEncryptedDocumentContent } from '@/hooks/useEncryptedDocumentContent';
import { useToast } from '@neutrino/ui';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';
import type { SheetRef } from '../formula';
import { refreshAcrossSheets } from '../recalculate';
import { buildRawSheetMap, evaluateSheets } from './sheetFileUtils';
import { officeAppForFile, withOoxmlExtension, stripOoxmlExtension, isTemplateFile } from '@/lib/officeFormats';
import { setPackageKind, type PackageKind } from '@/lib/ooxml/packageKind';
import { readNeutrinoModel } from '@/lib/ooxmlContainer';
import { useDocumentPreview } from '@/hooks/useDocumentPreview';
import { renderSheetFirstPage, sheetFirstPageSignature } from '../sheetPreview';
import { writeXlsx } from '@/lib/ooxml/xlsx/write';
import { readXlsx } from '@/lib/ooxml/xlsx/read';
import { yieldToMain } from '@/lib/yieldToMain';
import { useContentVersionGuard } from '@/hooks/useContentVersionGuard';
import { createSaveStateStore } from '@/components/editorChrome/EditorTitle';

/**
 * How long one save may hold the save chain before the next one is allowed to
 * run. Comfortably longer than a slow upload of a large sheet; short enough
 * that a request which will never answer does not cost the user a whole
 * editing session's worth of saves.
 */
const SAVE_DEADLINE_MS = 20_000;

/** How long to wait before re-sending a save whose request failed in transit. */
const SAVE_RETRY_DELAY_MS = 400;

/** And before trying again once that has failed too. */
const SAVE_AGAIN_MS = 15_000;

interface SaveOptions {
    /**
     * This save is the last thing the page does — the user is navigating away.
     * The request has to be allowed to outlive the document, or the browser
     * cancels it partway and the edit that triggered it is lost.
     */
    keepalive?: boolean;
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * A signal that aborts after `ms`, so a request with no answer releases its
 * connection instead of holding one open for the rest of the session. Without
 * this the deadline below would only stop the *waiting* — the socket would stay
 * occupied and take the retry down with it.
 *
 * `AbortSignal.timeout` is Baseline-supported but absent in older Safari and in
 * jsdom, where saving unguarded is the pre-existing behaviour.
 */
function abortAfter(ms: number): AbortSignal | undefined {
    return typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
        ? AbortSignal.timeout(ms)
        : undefined;
}

/**
 * `promise`, but rejecting if it has not settled within `ms`.
 *
 * The timer is cleared either way: a pending `setTimeout` per save would keep
 * the editor awake and, on the flush-on-unmount path, outlive the component.
 */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('save-timeout')), ms);
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/** The four bytes every zip — and so every `.xlsx` — opens with. */
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

function looksLikeWorkbook(bytes: Uint8Array): boolean {
    return bytes.byteLength >= ZIP_MAGIC.length && ZIP_MAGIC.every((b, i) => bytes[i] === b);
}

/**
 * The stored bytes of an `.xlsx`, decrypted when they need it.
 *
 * Whether they are ciphertext or plaintext is read off the bytes. This
 * used to ask `isNewEncryption` — "this session minted the key, so what is
 * stored must still be plaintext" — which reads the session rather than the
 * file and is wrong at both ends: a workbook created and then reopened before
 * the sealing save landed has a key ref and a plaintext body, and a load that
 * runs while the key is still being minted has the flag not yet set for a body
 * that is already ciphertext. A workbook is a zip, and ciphertext opening with
 * the zip magic is a 1-in-2^32 accident.
 */
function readStoredWorkbook(stored: Uint8Array, dek: Uint8Array | null): Uint8Array {
    if (stored.byteLength === 0 || !dek || looksLikeWorkbook(stored)) return stored;
    return decryptFile(stored, dek);
}


export function usePersistence({
    sheetId,
    dirtyRef,
    sheetsDataRef,
    sheetsColWidthsRef,
    sheetsRowHeightsRef,
    activeSheetIndexRef,
    sheetNamesRef,
    sheetColorsRef,
    flushActiveSheet,
    setData,
    setColWidths,
    setRowHeights,
    setSheetNames,
    setSheetColors,
    sheetsChartsRef,
    flushActiveCharts,
    setCharts,
    sheetsConditionalFormatsRef,
    flushActiveConditionalFormats,
    setConditionalFormats,
    sheetsTableRegionsRef,
    flushActiveTableRegions,
    setTableRegions,
}: {
    sheetId: string;
    dirtyRef: React.MutableRefObject<boolean>;
    sheetsDataRef: React.MutableRefObject<Map<string, CellProps>[]>;
    sheetsColWidthsRef: React.MutableRefObject<Map<number, number>[]>;
    sheetsRowHeightsRef: React.MutableRefObject<Map<number, number>[]>;
    activeSheetIndexRef: React.MutableRefObject<number>;
    sheetNamesRef: React.MutableRefObject<string[]>;
    sheetColorsRef: React.MutableRefObject<(string | null)[]>;
    flushActiveSheet: () => void;
    setData: React.Dispatch<React.SetStateAction<Map<string, CellProps>>>;
    setColWidths: React.Dispatch<React.SetStateAction<Map<number, number>>>;
    setRowHeights: React.Dispatch<React.SetStateAction<Map<number, number>>>;
    setSheetNames: React.Dispatch<React.SetStateAction<string[]>>;
    setSheetColors: React.Dispatch<React.SetStateAction<(string | null)[]>>;
    // Optional chart persistence — omit if charting is not enabled
    sheetsChartsRef?: React.MutableRefObject<ChartDef[][]>;
    flushActiveCharts?: () => void;
    setCharts?: React.Dispatch<React.SetStateAction<ChartDef[]>>;
    // Optional conditional formatting persistence — omit if feature is disabled
    sheetsConditionalFormatsRef?: React.MutableRefObject<CFRule[][]>;
    flushActiveConditionalFormats?: () => void;
    setConditionalFormats?: React.Dispatch<React.SetStateAction<CFRule[]>>;
    // Optional table-region persistence — omit if the feature isn't wired up
    sheetsTableRegionsRef?: React.MutableRefObject<TableRegion[][]>;
    flushActiveTableRegions?: () => void;
    setTableRegions?: React.Dispatch<React.SetStateAction<TableRegion[]>>;
}) {
    // `awaitDek`, not `dekRef` — the rule docs, slides, notes and drawing
    // already follow. `dekResolved` means the resolution *attempt* finished,
    // and for a spreadsheet created a moment ago the key is still being minted
    // when the editor's load effect first fires; sampling the ref there reports
    // "no key" for a file that is about to have one, and every save made in
    // that window warned the user their changes were not saved (issue #157).
    const { dekResolved, awaitDek } = useEncryptedDocumentContent({ id: sheetId, filename: 'sheet.xlsx' });
    const toast = useToast();
    // Rejects a save that would overwrite a revision written elsewhere since
    // this spreadsheet was loaded. See `useContentVersionGuard`.
    const versionGuard = useContentVersionGuard();
    const currentUser = useUser();
    // Drive's picture of this spreadsheet: the first sheet's top-left corner,
    // drawn from the copy of it the signature was taken from — so the picture
    // is always of the page the signature describes.
    const previewSheetRef = useRef<SheetData | undefined>(undefined);
    const preview = useDocumentPreview(sheetId, {
        render: () => renderSheetFirstPage(previewSheetRef.current),
    });
    const [title, setTitle] = useState('Untitled');
    const [yourRole, setYourRole] = useState<string>('owner');
    /**
     * The Drive file this spreadsheet is, once the load has resolved it.
     *
     * A spreadsheet is an `.xlsx`, so this is the only shape it has; there was
     * a second one — a bespoke JSON body with its own `SheetResponse` — and it
     * is gone, along with the `officeMode` flag that used to say which of the
     * two a given file was.
     */
    const fileRef = useRef<FileInfo | null>(null);
    /**
     * The package this spreadsheet was loaded from, decrypted.
     *
     * Held for the whole session so each save can hand it to `writeXlsx`, which
     * copies forward the parts nothing here models — a pivot table, an image, a
     * chart part written by Excel. Without it every autosave would silently
     * delete them. It costs one workbook of memory, which is what the load
     * already had in hand.
     */
    const storedPackageRef = useRef<Uint8Array | null>(null);
    /**
     * Whether the open file is an Excel template (`.xltx`, issue #235). Read
     * off the file at save time rather than held, so it can never disagree
     * with the name the save writes under.
     */
    const isTemplateOpen = () => !!fileRef.current
        && isTemplateFile(fileRef.current.mimeType ?? '', fileRef.current.name);
    const [isTemplate, setIsTemplate] = useState(false);
    // loadCount increments every time load() completes successfully.
    // The autosave useEffect depends on it so it restarts (with cleanup) on each reload.
    const [loadCount, setLoadCount] = useState(0);
    /**
     * Whether the grid holds this spreadsheet's stored content (issue #265).
     * Until a load has applied it, the grid is the empty one the editor mounts
     * with, and a save would write that over the workbook — so nothing saves,
     * and the editor locks the grid. Cleared when a load starts, since a reload
     * (a version restore) is replacing what is on screen too.
     */
    const [contentLoaded, setContentLoaded] = useState(false);
    const contentLoadedRef = useRef(false);
    const markContentLoaded = (loaded: boolean) => {
        contentLoadedRef.current = loaded;
        setContentLoaded(loaded);
    };
    const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
    // Always points to the latest save function so the flush-on-unmount effect
    // (which uses empty deps) can call it without a stale closure.
    const saveRef = useRef<(opts?: SaveOptions) => Promise<void>>(async () => {});
    // Every save (initial re-encryption, timer tick, flush-on-unmount) chains onto
    // this promise so the underlying PUT requests never overlap. Firing two
    // autosave PUTs back-to-back on the same connection has been observed to
    // truncate the second request's body in transit (server sees a multipart
    // "Payload(Incomplete)" 400) — almost certainly a keep-alive/connection-reuse
    // edge case between the browser and the dev/test proxy. Chaining guarantees
    // one request's response is fully received before the next one is sent.
    const saveChainRef = useRef<Promise<void>>(Promise.resolve());
    const saveAgainRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // For the title bar's save state; a store rather than state so a save does not re-render the grid.
    const [saveState] = useState(createSaveStateStore);

    const queueSave = (opts?: SaveOptions) => {
        saveChainRef.current = saveChainRef.current
            // Bounded, because everything queued behind a save waits for it. The
            // same connection-reuse fault that truncates a body can also leave a
            // PUT with no response at all, and an unbounded link here turns that
            // into an editor that never saves again — every later edit silently
            // dropped, with no error anywhere. Giving up on one save is recoverable;
            // the next timer tick tries again.
            .then(() => {
                saveState.set('saving');
                return withDeadline(saveRef.current(opts), SAVE_DEADLINE_MS);
            })
            .then(() => saveState.set('saved'), (err) => {
                saveState.set(err instanceof SavedOnDevice ? 'device' : 'error');
                // Still to be saved, though nothing more may be typed. A conflict is the user's to settle.
                if (versionGuard.inConflict()) return;
                if (saveAgainRef.current) clearTimeout(saveAgainRef.current);
                saveAgainRef.current = setTimeout(() => { dirtyRef.current = true; }, SAVE_AGAIN_MS);
            });
        return saveChainRef.current;
    };

    useEffect(() => (sheetId ? holdOpen(sheetId) : undefined), [sheetId]);

    // Back online: a save that is waiting need not wait any longer.
    useEffect(() => {
        const onOnline = () => {
            if (saveState.get() === 'device' || saveState.get() === 'error') void queueSave();
        };
        window.addEventListener('online', onOnline);
        return () => {
            window.removeEventListener('online', onOnline);
            if (saveAgainRef.current) clearTimeout(saveAgainRef.current);
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const serializeModel = (): SheetFile => {
        flushActiveSheet();
        flushActiveCharts?.();
        flushActiveConditionalFormats?.();
        flushActiveTableRegions?.();
        const sheetsData = refreshAcrossSheets(sheetsDataRef.current, sheetNamesRef.current);
        const fileSheets = sheetsData.map((sheetData, i) => {
            const cells: SheetFile['sheets'][0]['cells'] = {};
            for (const [id, cell] of sheetData) {
                cells[id] = { id, raw: cell.raw, value: cell.value, cellStyle: cell.cellStyle,
                    colSpan: cell.colSpan, rowSpan: cell.rowSpan, mergeAnchor: cell.mergeAnchor };
            }
            const cw = sheetsColWidthsRef.current[i];
            const rh = sheetsRowHeightsRef.current[i];
            const colWidthsObj = cw && cw.size > 0
                ? Object.fromEntries([...cw].map(([k, v]) => [String(k), v]))
                : undefined;
            const rowHeightsObj = rh && rh.size > 0
                ? Object.fromEntries([...rh].map(([k, v]) => [String(k), v]))
                : undefined;
            const color = sheetColorsRef.current[i] ?? undefined;
            const sheetCharts = sheetsChartsRef?.current[i];
            const sheetCF = sheetsConditionalFormatsRef?.current[i];
            const sheetTables = sheetsTableRegionsRef?.current[i];
            return {
                name: sheetNamesRef.current[i] ?? `Sheet ${i + 1}`,
                color,
                cells,
                colWidths: colWidthsObj,
                rowHeights: rowHeightsObj,
                charts: sheetCharts && sheetCharts.length > 0 ? sheetCharts : undefined,
                conditionalFormats: sheetCF && sheetCF.length > 0 ? sheetCF : undefined,
                tables: sheetTables && sheetTables.length > 0 ? sheetTables : undefined,
            };
        });
        return { sheets: fileSheets } as SheetFile;
    };

    /** The model as the string the search index and the JSON format both want. */
    const serialize = (): string => JSON.stringify(serializeModel());

    /**
     * The bytes an `.xlsx` spreadsheet is stored as: a real workbook, and only
     * that.
     *
     * This used to write a `{v, t}`-per-cell workbook with the whole model
     * packed in beside it as `neutrino/model.json`, because that was all
     * SheetJS's community build could write — no widths, no merges, no fills,
     * no conditional formats — so a save that wrote only the workbook would
     * have deleted all of it on every tick. `ooxml/xlsx/write.ts` writes them
     * as the SpreadsheetML they are, so the second copy is gone: what Excel
     * reads and what this editor reads back are the same bytes.
     *
     * The previously stored package is handed over so the parts nothing here
     * understands — a pivot table, an image, a chart part from Excel — survive
     * the save rather than being dropped by it.
     */
    const buildXlsxBytes = async (
        model: SheetFile = serializeModel(),
        kind: PackageKind = isTemplateOpen() ? 'template' : 'document',
    ): Promise<Uint8Array> => {
        const bytes = await writeXlsx(model, storedPackageRef.current ?? undefined);
        // The writer always produces a workbook; a template (issue #235) is the
        // same package with its main part declared as one. Following the file
        // that is open keeps a template a template on every autosave, which is
        // what Excel checks against the `.xltx` name.
        return kind === 'template' ? setPackageKind(bytes, 'sheets', 'template') : bytes;
    };

    const save = async ({ keepalive = false }: SaveOptions = {}) => {
        // The grid is not the spreadsheet yet: saving it would replace the
        // stored workbook with it (issue #265). Every save comes through here —
        // the timer, leaving the page, Back, an import.
        if (!contentLoadedRef.current) return;
        const transport = { signal: abortAfter(SAVE_DEADLINE_MS), keepalive };
        // Checked before the office branch, not after: office-mode bytes are
        // encrypted too. They used not to be, on the grounds that "downloading
        // the raw file must open in real Excel" (issue #43, criterion 3) — but
        // Drive's download decrypts client-side, so the .xlsx that reaches the
        // user's disk is identical either way. What the plaintext write bought
        // was a readable spreadsheet in object storage: issue #95.
        const dek = await awaitDek();
        if (!dek) {
            toast.warning(ENCRYPTION_WARNING_MESSAGE);
            return;
        }
        // A ref rather than state: `load()` writes it and then saves in the
        // same turn for a newly created spreadsheet, and a state update is not
        // visible to this closure until the next render.
        const meta = fileRef.current;
        if (meta) {
            // Once per save: the workbook and the search index are both made from it.
            let model!: SheetFile;
            let saved;
            try {
                saved = await versionGuard.write(async (check) => {
                    model = serializeModel();
                    const bytes = await buildXlsxBytes(model);
                    const send = () => saveFile(
                        { fileId: sheetId, userId: currentUser?.id, name: meta.name, dek, check },
                        (onSealed) => driveAutosaveEncryptedBytes(
                            sheetId, bytes, meta.name, dek, check, { ...transport, onSealed },
                        ),
                    );
                    try {
                        return await send();
                    } catch (err) {
                        // A 409 is not a transport fault: sending the same bytes
                        // again only fails against the same stale revision.
                        if (isContentVersionConflict(err) || err instanceof SavedOnDevice) throw err;
                        if (keepalive) throw new Error('save-failed-on-unload');
                        await delay(SAVE_RETRY_DELAY_MS);
                        return send();
                    }
                });
            } catch (err) {
                versionGuard.handleError(err);
                throw err;
            }
            previewSheetRef.current = model.sheets[0];
            preview.saved(sheetFirstPageSignature(model.sheets[0]), !!saved?.coverThumbnailUrl);
            // Search runs against a client-side index, so a spreadsheet the
            // editor never announces is one the user cannot find.
            indexOnSave(currentUser?.id, {
                id: sheetId,
                type: 'spreadsheet',
                title: stripOoxmlExtension(meta.name),
                content: extractSheetModelText(model),
            });
            return;
        }
    };
    saveRef.current = save;

    const manualSave = async () => {
        // A version of the empty grid would be a version of nothing (issue #265).
        if (!contentLoadedRef.current) return;
        // No key, no write. The plaintext fallback
        // this used to have wrote a readable version snapshot of an encrypted
        // spreadsheet, which is a file with no key ref and so no way back
        // (issue #95). The content is still in the editor, so unlocking and
        // pressing save again loses nothing.
        const dek = await awaitDek();
        if (!dek) {
            toast.warning(ENCRYPTION_WARNING_MESSAGE);
            return;
        }
        const meta = fileRef.current;
        if (meta) {
            const bytes = await buildXlsxBytes();
            try {
                const saved = await driveCreateEncryptedVersionBytes(sheetId, bytes, meta.name, dek);
                versionGuard.saved(saved?.contentVersion);
            } catch (err) {
                // No making a version without a connection, but the work can be kept safe.
                if (!isUnreachable(err)) throw err;
                await queueSave();
            }
            return;
        }
    };

    const timedSave = async () => {
        if (!dirtyRef.current) return;
        dirtyRef.current = false;
        // Flush any pending React startTransition updates (e.g. from cell editing)
        // so dataRef.current reflects the latest committed state before serialising.
        // Wrapped in try-catch for the same reason as the unmount flush: flushSync can
        // throw "flushSync was called from inside a lifecycle method" in React 18
        // concurrent mode. The drive save must still fire even if the flush is skipped.
        try { flushSync(() => {}); } catch (_) {}
        await queueSave();
    };

    // Single autosave interval, restarted cleanly after every load().
    // loadCount === 0 means load() has never completed, so no interval is started yet.
    useEffect(() => {
        if (loadCount === 0) return;
        intervalRef.current = setInterval(() => { timedSave(); }, 3_000);
        return () => {
            if (intervalRef.current !== null) {
                clearInterval(intervalRef.current);
                intervalRef.current = null;
            }
        };
    // timedSave captures refs (dirtyRef, fileRef) and awaitDek, none of which change identity,
    // so it is safe to omit it from the deps array.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [loadCount]);

    // Flush dirty state when the user leaves: tab hidden, page unload, or SPA navigation.
    // Uses empty deps so the cleanup always runs on unmount regardless of load state.
    // saveRef.current always points to the latest save, avoiding stale closure issues.
    useEffect(() => {
        const flush = () => {
            if (!dirtyRef.current || !fileRef.current) return;
            dirtyRef.current = false;
            // Flush any pending startTransition updates so dataRef.current reflects
            // the latest committed cell values before serialising (same as timedSave).
            // Wrapped in try-catch: calling flushSync during React 18 passive-effect
            // cleanup may throw "flushSync was called from inside a lifecycle method".
            // The save must still fire even if the flush is skipped.
            try { flushSync(() => {}); } catch (_) {}
            // Fire and forget — chained so it can't overlap another save, and
            // `keepalive` so the browser still delivers it once this document is
            // gone. Every path into here is the user leaving: the tab hidden,
            // the page unloading, or the editor unmounting under a navigation
            // that may well be a full document load. Without it the request is
            // torn down mid-flight and the edit is silently lost.
            queueSave({ keepalive: true });
        };
        const onVisibilityChange = () => { if (document.visibilityState === 'hidden') flush(); };
        document.addEventListener('visibilitychange', onVisibilityChange);
        window.addEventListener('pagehide', flush);
        return () => {
            document.removeEventListener('visibilitychange', onVisibilityChange);
            window.removeEventListener('pagehide', flush);
            flush();
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    /**
     * Load a serialized `SheetFile` into the editor.
     *
     * Shared by both storage formats: it is the body of a bespoke-JSON
     * spreadsheet, and it is also the model read out of an `.xlsx` (issue
     * #127). The caller treats a throw as "there is nothing readable here"
     * rather than as an empty spreadsheet to save over.
     */
    const applySheetFile = async (file: SheetFile): Promise<void> => {
        const rawSheets = file.sheets ?? [];
        if (rawSheets.length > 0) {
            const names = rawSheets.map((s, i) => s.name ?? `Sheet ${i + 1}`);
            // A turn for the browser between the passes, each of which walks every cell.
            await yieldToMain();
            // Pass 1: build raw maps (no formula evaluation yet)
            const rawMaps = rawSheets.map(buildRawSheetMap);
            await yieldToMain();
            // Pass 2: evaluate formulas with full cross-sheet context
            const allSheets: SheetRef[] = names.map((name, i) => ({ name, data: rawMaps[i] }));
            for (const _ of evaluateSheets(allSheets)) await yieldToMain();
            const allData = rawMaps;
            const allColWidths = rawSheets.map(s => {
                const m = new Map<number, number>();
                for (const [k, v] of Object.entries(s.colWidths ?? {})) m.set(Number(k), v);
                return m;
            });
            const allRowHeights = rawSheets.map(s => {
                const m = new Map<number, number>();
                for (const [k, v] of Object.entries(s.rowHeights ?? {})) m.set(Number(k), v);
                return m;
            });
            const colors = rawSheets.map(s => s.color ?? null);
            // Preserve any sheets the user added while the content download
            // was still in progress — load() is async and the user may have
            // pushed new entries to the refs before we get here.
            const extraData = sheetsDataRef.current.slice(allData.length);
            const extraColWidths = sheetsColWidthsRef.current.slice(allData.length);
            const extraRowHeights = sheetsRowHeightsRef.current.slice(allData.length);
            sheetsDataRef.current = [...allData, ...extraData];
            sheetsColWidthsRef.current = [...allColWidths, ...extraColWidths];
            sheetsRowHeightsRef.current = [...allRowHeights, ...extraRowHeights];
            const extraNames = extraData.map((_, i) => `Sheet ${allData.length + i + 1}`);
            const extraColors = extraData.map(() => null as string | null);
            setSheetNames([...names, ...extraNames]);
            setSheetColors([...colors, ...extraColors]);
            setData(allData[0]);
            setColWidths(allColWidths[0]);
            setRowHeights(allRowHeights[0]);
            // Restore charts if the hook is wired up; preserve any charts
            // the user placed on sheets they added during the download.
            if (sheetsChartsRef && setCharts) {
                const extraCharts = sheetsChartsRef.current.slice(allData.length);
                sheetsChartsRef.current = [
                    ...rawSheets.map(s => s.charts ?? []),
                    ...extraCharts,
                ];
                setCharts(sheetsChartsRef.current[0] ?? []);
            }
            // Restore conditional formats if the hook is wired up.
            if (sheetsConditionalFormatsRef && setConditionalFormats) {
                const extraCF = sheetsConditionalFormatsRef.current.slice(allData.length);
                sheetsConditionalFormatsRef.current = [
                    ...rawSheets.map(s => s.conditionalFormats ?? []),
                    ...extraCF,
                ];
                setConditionalFormats(sheetsConditionalFormatsRef.current[0] ?? []);
            }
            // Restore table regions if the hook is wired up.
            if (sheetsTableRegionsRef && setTableRegions) {
                const extraTableRegions = sheetsTableRegionsRef.current.slice(allData.length);
                sheetsTableRegionsRef.current = [
                    ...rawSheets.map(s => s.tables ?? []),
                    ...extraTableRegions,
                ];
                setTableRegions(sheetsTableRegionsRef.current[0] ?? []);
            }
        }
    };

    const runLoad = async () => {
        if (!sheetId) return;

        // Reset dirty so a reload (e.g. version restore) doesn't trigger the
        // colWidths/rowHeights save-on-change effect with stale unsaved state.
        dirtyRef.current = false;
        loadBlockedRef.current = false;
        markContentLoaded(false);

        // Waited for, not sampled: the editor fires this off `dekResolved`,
        // which is true while a brand-new spreadsheet's key is still being
        // minted. Reading the ref there reports "no key" and the whole load
        // then treats ciphertext as plaintext (issue #157).
        const dek = await awaitDek();

        // A spreadsheet is an `.xlsx` and nothing else, so the Drive file's own
        // metadata is the whole of what identifies it. This used to ask
        // `sheetsApi.getSheet` first and treat its 404 as "not bespoke JSON,
        // therefore OOXML"; that format never held a file and is gone, and so
        // is the probe.
        const source = await openSource(sheetId, currentUser?.id);
        let meta: FileInfo;
        try {
            // Not `getFileMetadata`, which answers only the file's owner.
            meta = await source.info();
        } catch {
            // Genuinely missing — leave the sheet in its existing
            // "not loaded" state; do NOT start autosave.
            return;
        }
        const app = officeAppForFile(meta.mimeType ?? '', meta.name);
        if (app !== 'sheets') return; // not an .xlsx this editor can open
        fileRef.current = meta;
        setIsTemplate(isTemplateOpen());
        setTitle(stripOoxmlExtension(meta.name));
        setYourRole(meta.yourRole ?? 'owner');
        // Seed the stale-write guard from the revision this load saw.
        versionGuard.observe(meta.contentVersion);
        {
            try {
                // `driveReadBytes`, not `downloadFile`: a workbook created a
                // moment ago has no body, and the download endpoint answers
                // that with 409 `NO_CONTENT` rather than with the zero bytes
                // the empty branch below is written for.
                const stored = source.unsent ? source.unsent.bytes : await source.bytes(meta);
                // Ciphertext, and no key to open it. The unlock gate is an
                // overlay rather than a hard gate, so this editor mounts while
                // the vault is still locked on every page load, and
                // `dekResolved` goes true with nothing resolved. Reading on
                // from here hands the ciphertext to the workbook parser, which
                // does not refuse it — SheetJS falls back to reading unknown
                // bytes as text and fills the grid with them (issue #157 in a
                // new place). Leave the spreadsheet untouched and unstarted;
                // `load()` reads again once the key lands.
                if (!dek && stored.byteLength > 0 && !looksLikeWorkbook(stored)) {
                    loadBlockedRef.current = true;
                    return;
                }
                // Saves are encrypted, so a file that already has a key ref
                // holds ciphertext — but one uploaded before this, or created
                // and not yet sealed, is still the plaintext workbook it
                // arrived as. Which it is comes off the bytes; no body at all
                // is neither, and decrypting that would report a new workbook
                // as an unreadable one.
                const plain = readStoredWorkbook(stored, dek);

                // A spreadsheet created here starts with no body at all: an
                // `.xlsx` is a zip, so the server writes no seed and the first
                // save below is what makes the file a real workbook. Reading
                // zero bytes as one would only raise "failed to open" on every
                // new spreadsheet.
                if (plain.byteLength === 0) {
                    markContentLoaded(true);
                    setLoadCount(c => c + 1);
                    await queueSave();
                    return;
                }

                // Held for the next save, which hands it to `writeXlsx` so the
                // parts this does not model — a pivot table, an image — are
                // still in the file when it goes back to Excel.
                storedPackageRef.current = plain;

                // A spreadsheet saved before the OOXML writer was complete
                // carries a `neutrino/model.json` part beside a workbook that
                // was only a projection of it. Reading that workbook would lose
                // everything the projection dropped, so the part still wins
                // where it exists. Nothing writes one any more, so this shrinks
                // to nothing as spreadsheets are reopened and saved.
                const legacy = await readNeutrinoModel(plain, 'sheets');
                // Parsed straight into the model: this used to serialise the workbook to JSON only to
                // parse it back, a whole extra pass over every cell.
                const file = legacy ? (JSON.parse(legacy) as SheetFile) : await readXlsx(plain);
                await applySheetFile(file);
                markContentLoaded(true);
                // Edits kept on this device that the server still has to be given.
                if (source.unsent) dirtyRef.current = true;
                setLoadCount(c => c + 1);
                previewSheetRef.current = file.sheets[0];
                preview.loaded(sheetFirstPageSignature(file.sheets[0]), !!meta.coverThumbnailUrl);
            } catch {
                toast.error('Failed to open this file for editing');
            }
            return;
        }
    };

    /**
     * The load in flight, if any.
     *
     * The editor fires `load()` from an effect keyed on `dekResolved`, and for
     * a spreadsheet created a moment ago that flips true, back to false, and
     * true again as the key is minted — so the same file is asked for twice,
     * moments apart (issue #157). Handing the second caller the first one's
     * promise keeps its read from landing *after* the first one's opening save
     * and painting the blank workbook back over anything typed in between. A
     * later reload — a version restore — starts a fresh one, since nothing is
     * in flight by then.
     */
    const loadInFlightRef = useRef<Promise<void> | null>(null);

    /**
     * Set when a load stopped because the stored bytes need a key the session
     * did not have yet, and cleared by the load that replaces it.
     *
     * That load applied nothing, so deduplicating the next caller into it (see
     * `load`) would leave the spreadsheet permanently empty — the read that
     * *can* open the file never happening.
     */
    const loadBlockedRef = useRef(false);

    const startLoad = (): Promise<void> => {
        const inFlight = runLoad().finally(() => {
            if (loadInFlightRef.current === inFlight) loadInFlightRef.current = null;
        });
        loadInFlightRef.current = inFlight;
        return inFlight;
    };

    const load = (): Promise<void> => {
        const inFlight = loadInFlightRef.current;
        if (!inFlight) return startLoad();
        // A load is already running. Normally that *is* this load — but a load
        // that started before the vault unlocked reads bytes it cannot open and
        // applies nothing (see `loadBlockedRef`), and the caller arriving with
        // the key is the one that has to read them again. Chained rather than
        // concurrent: two reads of the same file racing each other is how the
        // blank workbook used to land on top of what was typed.
        return inFlight.catch(() => {}).then(() => {
            if (!loadBlockedRef.current) return;
            loadBlockedRef.current = false;
            return startLoad();
        });
    };

    const updateTitle = async (event: React.FocusEvent<HTMLElement>) => {
        const newTitle = (event.currentTarget as HTMLElement).innerHTML;
        setTitle(newTitle);
        // The extension goes back on: the title is what the user typed, and the
        // file still has to land on disk as a workbook Excel opens.
        const name = withOoxmlExtension(newTitle, 'sheets', { template: isTemplateOpen() });
        if (fileRef.current && name !== fileRef.current.name) {
            fileRef.current = { ...fileRef.current, name };
            await filesystemApi.updateFile(sheetId, { name });
        }
    };

    return {
        versionGuard,
        /** The Drive file this spreadsheet is, once loaded. */
        fileRef,
        title,
        setTitle,
        yourRole,
        /** Whether the stored content is in the grid yet; nothing may edit or save before it is. */
        contentLoaded,
        load,
        /** The spreadsheet's key, once it is known. */
        awaitDek,
        /**
         * Queued, not the raw `save`. Callers outside this hook — the back
         * button, the CSV/XLSX imports, the template apply — were the one path
         * that could still put two autosave PUTs on the wire at once, which is
         * exactly what the chain was built to prevent.
         */
        save: queueSave,
        saveState,
        manualSave,
        serialize,
        serializeModel,
        updateTitle,
        activeSheetIndexRef,
        /** True once the E2EE DEK resolution attempt has completed. */
        dekResolved,
        /** Whether the open file is an Excel template (`.xltx`). */
        isTemplate,
        /** The workbook as stored bytes, as a document or as a template (Export as template). */
        buildPackage: (kind: PackageKind) => buildXlsxBytes(serializeModel(), kind),
    };
}
