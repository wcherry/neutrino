'use client';

import { EditorDocIcon, EditorSaveState, createSaveStateStore } from '@/components/editorChrome/EditorTitle';
import { EditorShellActions } from '@/components/editorChrome/EditorShellActions';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useEditorExit } from '@/lib/editorReturn';
import dynamic from 'next/dynamic';
import { ArrowLeft, History, Layers as LayersIcon, Palette } from 'lucide-react';
import { PanelRail, Spinner, useToast, type RailPanel, type RailSide, type RailSpec } from '@neutrino/ui';
import { useRailState } from '@/lib/panelLayouts';
import { drawingApi, extractDrawingText } from '@neutrino/api-drawing';
import { driveReadBytes, isMissingEncryptionKey } from '@neutrino/api-drive';
import { useUser } from '@neutrino/auth';

import { readStoredBody } from '@/lib/storedBody';
import { indexOnSave } from '@/lib/searchIndexUpdate';
import { useContentVersionGuard } from '@/hooks/useContentVersionGuard';
import { VersionConflictDialog } from '@/components/VersionConflictDialog';
import { useEncryptedDocumentContent } from '@/hooks/useEncryptedDocumentContent';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';
import type { ImagePickerResult } from '@/components/InsertImageDialog';

import {
  createDocument,
  createPaintLayer,
  createRasterLayer,
  DEFAULT_VECTOR_STYLE,
} from './document/factory';
import { parseDocument, serializeDocument } from './document/serialize';
import { useDocumentPreview } from '@/hooks/useDocumentPreview';
import { blobToPreviewJpeg } from '@/lib/documentPreview';
import { selectionRender, selectionToPng } from './io/selectionImage';
import { writeCanvasClip, writeClipboardImage } from '@/lib/canvasClipboard';
import { useFileTitle } from '@/lib/pageTitle';
import {
  findNode,
  flattenTree,
  groupNodes,
  isDocumentEmpty,
  reorderWithinParent,
  ungroupNode,
} from './document/tree';
import {
  addNode,
  addObjects,
  attachAsset,
  clearGuides,
  cloneNode,
  deleteNode,
  duplicateNode,
  newGroup,
  offsetCopies,
  patchAsset,
  patchObjects,
  removeObjects,
  setGrid,
  setLayerObjects,
  setNodesProps,
  setRasterSource,
  // Aliased: `setSelection` is also this component's React state setter for the
  // *object* selection, and the two mean different things — one names what a
  // drag moves, the other the region a brush is confined to.
  setSelection as setPixelSelection,
  setSnap,
  setTitle,
  setViewport,
  setWorkspace,
} from './document/edits';
import { createAsset, findAsset, hashDataUrl } from './document/assets';
import { formatMeasure, workspaceOf } from './document/workspace';
import { maskSelection, selectionToMaskSurface } from './document/selection';
import { domSurfaceFactory, loadDocumentBitmaps } from './render/renderDocument';
import { createCanvasRenderer, OraReadError, readOra, writeOra } from './io/ora';
import { readSvg, SvgReadError } from './io/svg';
import { applyPreset, clampBrush, createBrush, type BrushSettings } from './paint';
import { DrawingCanvas, type DrawingCanvasHandle } from './DrawingCanvas';
import { DrawingToolbar } from './DrawingToolbar';
import { DrawingMenuBar } from './DrawingMenuBar';
import { StatusBar } from './StatusBar';
import { StylePanel } from './StylePanel';
import { LayersPanel } from './LayersPanel';
import { ExportDialog, type OraExportOptions, type PngExportOptions, type SvgExportOptions } from './ExportDialog';
import {
  isPaintTool,
  PAINT_TOOL_BRUSH,
  selectionCount,
  TOOL_NAMES,
  type DrawingDocument,
  type DrawingNode,
  type Selection,
  type ToolType,
  type Transform,
  type VectorObject,
  type VectorStyle,
} from './types';
import { useCommands } from '@neutrino/commands';
import styles from './page.module.css';
import { preferences } from '@neutrino/preferences';

const VersionHistoryPanel = dynamic(
  () => import('@/components/VersionHistoryPanel').then((m) => ({ default: m.VersionHistoryPanel })),
  { ssr: false },
);

/**
 * Loaded on demand, like the version history panel.
 *
 * Not only for the bundle: the picker reaches Drive through `@/lib/api`, the
 * barrel that re-exports every `@neutrino/api-*` package, so importing it at
 * module scope pulls the whole API surface into the editor's graph for a dialog
 * most sessions never open.
 */
const InsertImageDialog = dynamic(
  () => import('@/components/InsertImageDialog').then((m) => ({ default: m.InsertImageDialog })),
  { ssr: false },
);

const AUTOSAVE_DELAY = 1000;
/** How long to wait before trying again when a save is already on the wire. */
const SAVE_RETRY_DELAY = 300;
const HISTORY_DELAY = 500;
const HISTORY_LIMIT = 100;

/**
 * Where the brush is remembered between sessions.
 *
 * A synced preference (`drawing.brush`) and not the document: a brush is a
 * tool, not content (`agent_docs/drawing_app_redesign.md` §3), so it belongs to
 * the person rather than to the drawing — the same rule the theme and the
 * calendar's week start follow. Storing it in the file would make opening
 * somebody else's drawing silently change your brush.
 */
function loadBrush(): BrushSettings {
  const fallback = createBrush('brush');
  const stored = preferences.get('drawing.brush');
  if (!stored) return fallback;
  // Merged over a real preset rather than trusted outright: the stored shape
  // is from whichever build last wrote it, and a missing `pressure` object
  // would be read on the first stroke.
  return clampBrush({ ...fallback, ...(stored as Partial<BrushSettings>) });
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * The stored drawing as text, and whether the server was holding it in the
 * clear — the body seeded at creation, or one saved before drawings were
 * encrypted.
 *
 * Which one it is comes off the bytes rather than off a session flag: a drawing
 * created and then reloaded before anything encrypted it has a key reference
 * *and* a plaintext body, and trusting the flag there means decrypting
 * plaintext, failing, and opening the drawing empty.
 */
interface StoredDrawing {
  raw: string;
  wasPlaintext: boolean;
  /**
   * The file held bytes that would not open with this key.
   *
   * Kept separate from an empty `raw`, and the distinction is the whole point:
   * a *zero-byte* file is a newly created drawing that the editor should seed
   * and save, while bytes that failed to decrypt are somebody's content that
   * saving would destroy. Collapsing the two — as returning `''` for both does
   * — means the first autosave writes a blank canvas over a drawing whose key
   * was merely unavailable.
   */
  unreadable: boolean;
}

async function readStoredDrawing(drawingId: string, dek: Uint8Array): Promise<StoredDrawing> {
  // `driveReadBytes`, not `storageApi.downloadFile`: a drawing is created with
  // no body at all (see `native_types.rs`), and the download endpoint answers a
  // row with no blob with 409 `NO_CONTENT` rather than with zero bytes. Reading
  // that as an error meant every newly created drawing opened on "Failed to
  // load drawing" — the same bug the OOXML editors had, which is what this
  // helper was written for. It still throws `CONTENT_MISSING`, so a row that
  // outlived its blob stays a real failure and not an empty canvas.
  const stored = await driveReadBytes(drawingId);
  if (stored.length === 0) return { raw: '', wasPlaintext: false, unreadable: false };

  try {
    const { text, wasPlaintext } = readStoredBody(stored, dek);
    return { raw: text, wasPlaintext, unreadable: false };
  } catch {
    return { raw: '', wasPlaintext: false, unreadable: true };
  }
}

/**
 * An image as pixels on the canvas.
 *
 * The picker hands back a URL — a Drive download, a remote link, or a data URL
 * for an encrypted file it already decrypted. A raster layer needs the bytes
 * themselves, so the image is decoded and re-encoded as a PNG data URL: the
 * document is one encrypted blob, and a layer pointing at a URL would be a
 * second thing to fetch, keep in step and lose.
 */
async function rasterSourceFromImage(
  src: string,
  canvas: { width: number; height: number },
): Promise<ReturnType<typeof createRasterLayer>['source'] | null> {
  const image = await new Promise<HTMLImageElement | null>((resolve) => {
    const element = new Image();
    element.crossOrigin = 'anonymous';
    element.onload = () => resolve(element);
    element.onerror = () => resolve(null);
    element.src = src;
  });
  if (!image || !image.naturalWidth || !image.naturalHeight) return null;

  // Fitted inside the canvas and centred, never enlarged — an image dropped in
  // at 4000px on a 1920px canvas should arrive usable, not mostly off-page.
  const scale = Math.min(1, canvas.width / image.naturalWidth, canvas.height / image.naturalHeight);
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));

  const surface = document.createElement('canvas');
  surface.width = width;
  surface.height = height;
  const ctx = surface.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(image, 0, 0, width, height);

  return {
    dataUrl: surface.toDataURL('image/png'),
    width,
    height,
    x: Math.round((canvas.width - width) / 2),
    y: Math.round((canvas.height - height) / 2),
  };
}

type Clipboard =
  | { kind: 'objects'; objects: VectorObject[] }
  | { kind: 'nodes'; nodes: DrawingNode[] }
  | null;

/** Drawing's panels and the rails they start in — today's places. */
const DRAWING_SIDES: RailSide[] = ['left', 'right'];
const DRAWING_PANEL_SPEC: RailSpec = {
  sides: DRAWING_SIDES,
  panels: [
    { id: 'layers', side: 'left' },
    { id: 'style', side: 'right' },
    { id: 'history', side: 'right' },
  ],
};
const DRAWING_PANELS_OPEN: Partial<Record<RailSide, string>> = { left: 'layers', right: 'style' };

export function DrawingEditor() {
  const searchParams = useSearchParams();
  const exitEditor = useEditorExit('/drawing');
  const drawingId = searchParams.get('id');
  const currentUser = useUser();
  const toast = useToast();
  const versionGuard = useContentVersionGuard();

  const { dekRef, dekResolved, awaitDek } = useEncryptedDocumentContent({
    id: drawingId ?? '',
    filename: 'drawing.json',
  });

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitleState] = useState('Untitled drawing');
  useFileTitle(title);
  const [doc, setDoc] = useState<DrawingDocument>(() => createDocument());
  const [selection, setSelection] = useState<Selection>(null);
  const [activeLayerId, setActiveLayerId] = useState('');
  const [tool, setTool] = useState<ToolType>('select');
  const [newObjectStyle, setNewObjectStyle] = useState<VectorStyle>({ ...DEFAULT_VECTOR_STYLE });
  const [bitmaps, setBitmaps] = useState<ReadonlyMap<string, CanvasImageSource>>(new Map());
  const [zoom, setZoom] = useState(100);
  // Layers on the left, style and version history on the right — tabs in rails (lib/panelLayouts.ts).
  const panels = useRailState('drawing-editor', DRAWING_PANEL_SPEC, DRAWING_PANELS_OPEN);
  const [showExport, setShowExport] = useState(false);
  const [showImagePicker, setShowImagePicker] = useState(false);
  const [clipboard, setClipboard] = useState<Clipboard>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [brush, setBrush] = useState<BrushSettings>(loadBrush);
  const [maskEditing, setMaskEditing] = useState(false);

  const canvasRef = useRef<DrawingCanvasHandle>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  /** One hidden input, reused for both importers — see `handleImportFile`. */
  const importInputRef = useRef<HTMLInputElement>(null);
  const importKindRef = useRef<'ora' | 'svg'>('ora');
  const docRef = useRef(doc);
  const selectionRef = useRef(selection);
  const activeLayerRef = useRef(activeLayerId);
  const clipboardRef = useRef(clipboard);
  /**
   * The file name the server last told us it holds.
   *
   * The autosave endpoint applies a rename carried in its `metadata` part, so a
   * save that sends a title *renames the file*. A body-only save must therefore
   * send none: the first save of a newly created drawing would otherwise carry
   * the name the file had when it was opened and undo a rename made in between
   * — which is what reverted "My New Drawing" back to "Untitled drawing" a
   * second after the PATCH that set it.
   */
  const serverTitleRef = useRef('');
  /** Read only by the save, which records the armed tool in the workspace. */
  const toolRef = useRef(tool);
  docRef.current = doc;
  selectionRef.current = selection;
  activeLayerRef.current = activeLayerId;
  clipboardRef.current = clipboard;
  toolRef.current = tool;

  // ── History ───────────────────────────────────────────────────────
  //
  // Snapshots of the whole document. The tree is persistent — every edit
  // rewrites only the path to the node it touched — so a snapshot shares almost
  // all of its structure with the one before it, and the cost is a pointer per
  // step rather than a copy of the drawing.
  const historyRef = useRef<DrawingDocument[]>([]);
  const historyIndexRef = useRef(-1);
  const historyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skipHistoryRef = useRef(false);

  const pushHistory = useCallback((next: DrawingDocument) => {
    if (historyTimerRef.current) clearTimeout(historyTimerRef.current);
    historyTimerRef.current = setTimeout(() => {
      historyTimerRef.current = null;
      const trimmed = historyRef.current.slice(0, historyIndexRef.current + 1);
      trimmed.push(next);
      // A long session should not grow without bound; the oldest steps go first.
      const overflow = Math.max(0, trimmed.length - HISTORY_LIMIT);
      historyRef.current = trimmed.slice(overflow);
      historyIndexRef.current = historyRef.current.length - 1;
      setCanUndo(historyIndexRef.current > 0);
      setCanRedo(false);
    }, HISTORY_DELAY);
  }, []);

  const isDirtyRef = useRef(false);

  /** The single entry point for changing the drawing. */
  const applyDocument = useCallback((next: DrawingDocument) => {
    setDoc((prev) => {
      if (next === prev) return prev;
      isDirtyRef.current = true;
      if (skipHistoryRef.current) skipHistoryRef.current = false;
      else pushHistory(next);
      return next;
    });
  }, [pushHistory]);

  const restore = useCallback((step: number) => {
    // A pending debounced snapshot would land after the restore and re-push the
    // state being undone, so it is flushed into history first.
    if (historyTimerRef.current) {
      clearTimeout(historyTimerRef.current);
      historyTimerRef.current = null;
      historyRef.current = [...historyRef.current.slice(0, historyIndexRef.current + 1), docRef.current];
      historyIndexRef.current = historyRef.current.length - 1;
    }
    const index = historyIndexRef.current + step;
    if (index < 0 || index >= historyRef.current.length) return;
    historyIndexRef.current = index;
    skipHistoryRef.current = true;
    isDirtyRef.current = true;
    setDoc(historyRef.current[index]);
    setSelection(null);
    setCanUndo(index > 0);
    setCanRedo(index < historyRef.current.length - 1);
  }, []);

  const handleUndo = useCallback(() => restore(-1), [restore]);
  const handleRedo = useCallback(() => restore(1), [restore]);

  // ── Load ──────────────────────────────────────────────────────────

  /** The drawing on screen, once it has been read with its key. */
  const loadedIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!drawingId) {
      setError('No drawing ID provided');
      setLoading(false);
      return;
    }
    if (!dekResolved) return;
    // Lock and unlock re-resolve the key, which runs this again. Once a drawing is open that must
    // not reload it over the edits and the rename made since; before then (the page opened before
    // the keyring was unlocked, say) it is exactly what opens it.
    if (loadedIdRef.current === drawingId) return;

    let cancelled = false;
    setError(null);
    setLoading(true);

    async function load() {
      try {
        const drawing = await drawingApi.getDrawing(drawingId!);
        if (cancelled) return;
        setTitleState(drawing.title);
        serverTitleRef.current = drawing.title;
        versionGuard.observe(drawing.contentVersion);

        // No key, so no way to tell an empty drawing from one that cannot be read. A blank canvas
        // here could be saved over the real drawing as soon as the key arrived.
        if (!dekRef.current) {
          setError('Unlock your encryption key to open this drawing.');
          return;
        }
        const { raw, wasPlaintext, unreadable } = await readStoredDrawing(drawingId!, dekRef.current);
        if (cancelled) return;

        // Bytes this key cannot open. Nothing is rendered and nothing is
        // written: opening a blank canvas here would let the first autosave
        // replace a drawing whose key is merely unavailable — a locked vault,
        // a rotated key, a file shared before it was resealed.
        if (unreadable) {
          setError('This drawing could not be decrypted. Unlock your encryption key and reload.');
          return;
        }

        // Seal it: nothing else will. Autosave only fires on an edit, so a
        // drawing opened and closed untouched would keep its plaintext body.
        if (wasPlaintext && raw && dekRef.current) {
          drawingApi
            .autosaveEncryptedContent(
              drawingId!, raw, 'drawing.json', dekRef.current, { title: drawing.title },
              versionGuard.check(),
            )
            .then((meta) => versionGuard.saved(meta.contentVersion))
            .catch(() => {});
        }

        const stored = parseDocument(raw);

        // Bytes that are not a drawing this build understands. They are still
        // somebody's bytes: opening a blank canvas over them would let the very
        // next autosave overwrite the file, and a body that failed to decrypt
        // looks exactly like this. So the editor refuses rather than opens —
        // the same rule the diagrams canvas applies to a foreign SVG.
        if (!stored && raw) {
          setError('This file is not a drawing this version can open.');
          return;
        }

        // A newly created drawing is a zero-byte file: the server writes no seed
        // (see `native_types.rs`), so the first body is this one, and it has to
        // be written even if nothing is drawn — otherwise the drawing has no
        // content at all until somebody happens to touch it.
        const loaded = stored ?? createDocument({ title: drawing.title });
        loadedIdRef.current = drawingId;
        if (!stored) isDirtyRef.current = true;
        historyRef.current = [loaded];
        historyIndexRef.current = 0;
        setCanUndo(false);
        setCanRedo(false);
        setDoc(loaded);
        previewRef.current.loaded(serializeDocument(loaded), !!drawing.coverThumbnailUrl);

        // Where the last session left off: the layer, the tool and what was
        // selected (redesign §5). Each is restored only if it still resolves —
        // a layer that has since been deleted, or a tool this build no longer
        // has, falls back rather than leaving the editor pointed at nothing.
        const workspace = workspaceOf(loaded.workspace);
        const storedLayer = workspace.activeLayerId
          ? flattenTree(loaded.root).find((f) => f.node.id === workspace.activeLayerId)
          : undefined;
        const firstVectorLayer = flattenTree(loaded.root).find((f) => f.node.type === 'vector');
        setActiveLayerId((storedLayer ?? firstVectorLayer)?.node.id ?? '');

        if (workspace.activeTool && (TOOL_NAMES as readonly string[]).includes(workspace.activeTool)) {
          setTool(workspace.activeTool as ToolType);
        }
        const restored = (workspace.selectedIds ?? [])
          .filter((id) => findNode(loaded.root, id) !== null);
        if (restored.length) setSelection({ kind: 'nodes', ids: restored });
      } catch {
        if (!cancelled) setError('Failed to load drawing');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawingId, dekResolved]);

  // Raster layers and masks hold PNG data URLs; decoding is asynchronous while
  // painting a frame is not, so they are decoded here and handed to the canvas.
  //
  // The previous map is passed back in so already-decoded layers are carried
  // forward rather than re-decoded. That matters most while painting: every
  // brush stroke produces a new document, and without the carry-forward each
  // one would re-decode every *other* raster layer in the drawing.
  const bitmapsRef = useRef(bitmaps);
  bitmapsRef.current = bitmaps;

  // Drive's picture of this drawing: the whole canvas flattened, through the
  // same renderer the .ora export's merged image uses. A drawing is one page,
  // so its signature is the document — less the workspace, which is folded in
  // only at save time and is not part of the picture.
  const preview = useDocumentPreview(drawingId, {
    render: async () =>
      blobToPreviewJpeg(
        await createCanvasRenderer(docRef.current, { bitmaps: bitmapsRef.current }).renderMerged(),
      ),
  });
  const previewRef = useRef(preview);
  previewRef.current = preview;
  useEffect(() => {
    let cancelled = false;
    loadDocumentBitmaps(doc, bitmapsRef.current).then((next) => {
      if (!cancelled) setBitmaps(next);
    });
    return () => { cancelled = true; };
  }, [doc]);

  // ── Autosave ──────────────────────────────────────────────────────

  const saveInProgress = useRef(false);
  /** Moves to save again without an edit. */
  const [saveRequest, setSaveRequest] = useState(0);
  // For the title bar's save state in the new looks; a store so a save does not re-render the editor.
  const saveStateRef = useRef(createSaveStateStore());

  /**
   * The document plus where the session had got to — redesign §5's viewport,
   * active tool and selected objects.
   *
   * Folded in **at save time rather than at edit time**, and that is the whole
   * reason this exists as a function: panning the canvas or picking up a
   * different tool would otherwise be a document change, and a document change
   * is an undo step. Fifty of them between two brush strokes would make ⌘Z
   * scroll the page instead of undoing the stroke.
   */
  const withSessionState = useCallback((document_: DrawingDocument): DrawingDocument => {
    const selection_ = selectionRef.current;
    return setWorkspace(setViewport(document_, { ...transformRef.current }), {
      activeTool: toolRef.current,
      activeLayerId: activeLayerRef.current,
      ...(selection_ ? { selectedIds: selection_.ids } : { selectedIds: [] }),
    });
  }, []);

  /**
   * Everything the save needs that is not part of *what* is being saved.
   *
   * These are read through a ref rather than listed as dependencies because
   * several of them — `awaitDek`, `versionGuard`, `toast` — are rebuilt on
   * every render. Depending on them re-runs the effect whenever anything at all
   * re-renders, and since the effect's cleanup clears the pending timer, the
   * save is pushed a further second into the future each time. The history
   * debounce alone (a `setCanUndo` half a second after every edit) is enough to
   * do it, and on a canvas that re-renders as the pointer moves the save would
   * never land at all.
   */
  const saveDepsRef = useRef({ awaitDek, versionGuard, toast, userId: currentUser?.id });
  saveDepsRef.current = { awaitDek, versionGuard, toast, userId: currentUser?.id };

  useEffect(() => {
    if (loading || !drawingId || !isDirtyRef.current) return;

    let timer: ReturnType<typeof setTimeout>;

    const attempt = () => {
      // A save is already in flight, so this one holds newer state than the one
      // on the wire. Retry rather than return: `isDirtyRef` staying true does
      // not bring us back here, because nothing re-runs this effect until the
      // document changes again — so dropping it strands the edit until the next
      // keystroke, or forever if there is none.
      if (saveInProgress.current) {
        timer = setTimeout(attempt, SAVE_RETRY_DELAY);
        return;
      }
      if (!isDirtyRef.current) return;

      isDirtyRef.current = false;
      saveInProgress.current = true;
      saveStateRef.current.set('saving');

      const { awaitDek: resolveDek, versionGuard: guard, toast: notify, userId } = saveDepsRef.current;
      const body = serializeDocument(withSessionState(setTitle(docRef.current, title)));
      // Only when it actually changed here — see `serverTitleRef`.
      const metadata = title === serverTitleRef.current ? undefined : { title };

      // `awaitDek`, not `dekRef.current`: the first autosave after a reload
      // routinely lands while the key is still resolving, and reading the ref
      // there reports "no key" for a drawing that has one.
      resolveDek()
        .then((dek) => {
          if (!dek) throw new Error('no-dek');
          return drawingApi.autosaveEncryptedContent(
            drawingId, body, 'drawing.json', dek, metadata, guard.check(),
          );
        })
        .then((meta) => {
          saveStateRef.current.set('saved');
          guard.saved(meta.contentVersion);
          serverTitleRef.current = meta.title;
          previewRef.current.saved(serializeDocument(docRef.current), !!meta.coverThumbnailUrl);
          indexOnSave(userId, {
            id: drawingId,
            type: 'drawing',
            title,
            content: extractDrawingText(body),
          });
        })
        .catch((err) => {
          saveStateRef.current.set('error');
          if (isMissingEncryptionKey(err)) {
            notify.warning(ENCRYPTION_WARNING_MESSAGE);
            return;
          }
          guard.handleError(err);
        })
        .finally(() => { saveInProgress.current = false; });
    };

    timer = setTimeout(attempt, AUTOSAVE_DELAY);
    return () => clearTimeout(timer);
    // `withSessionState` is stable — it reads everything through refs — so
    // listing it here costs nothing. Anything that is *not* stable belongs in
    // `saveDepsRef`; see the note above it.
  }, [doc, title, drawingId, loading, saveRequest, withSessionState]);

  // ── Brushes ───────────────────────────────────────────────────────

  useEffect(() => {
    // Refused (and only for this session) if it outgrows the preference's size limit.
    preferences.set('drawing.brush', brush as unknown as Record<string, unknown>);
  }, [brush]);

  /**
   * Arming a paint tool loads its preset and makes sure there is somewhere to
   * paint.
   *
   * The layer is created here rather than on the first stroke because a stroke
   * that has to create its own target cannot also *be* that stroke — React
   * state is not available until the next render, so the gesture that made the
   * layer would be the one gesture that drew nothing.
   */
  useEffect(() => {
    if (!isPaintTool(tool)) return;
    setBrush((current) => (
      current.type === PAINT_TOOL_BRUSH[tool] ? current : applyPreset(current, PAINT_TOOL_BRUSH[tool])
    ));

    const document_ = docRef.current;
    const active = findNode(document_.root, activeLayerRef.current);
    if (active?.type === 'raster') return;

    const existing = flattenTree(document_.root).find((f) => f.node.type === 'raster');
    if (existing) {
      setActiveLayerId(existing.node.id);
      return;
    }
    const layer = createPaintLayer(document_.canvas, 'Paint 1');
    applyDocument(addNode(document_, layer));
    setActiveLayerId(layer.id);
  }, [tool, applyDocument]);

  // Painting on a mask is only meaningful while the active layer has one, so
  // the mode drops itself rather than silently sending strokes to the layer.
  const activeMaskSource = findNode(doc.root, activeLayerId)?.mask?.source;
  useEffect(() => {
    if (!activeMaskSource) setMaskEditing(false);
  }, [activeMaskSource]);

  // ── Pixel selection ───────────────────────────────────────────────

  const handleSelectAllPixels = useCallback(() => {
    const document_ = docRef.current;
    applyDocument(setPixelSelection(document_, {
      kind: 'rect',
      rect: { x: 0, y: 0, width: document_.canvas.width, height: document_.canvas.height },
    }));
  }, [applyDocument]);

  const handleDeselectPixels = useCallback(() => {
    applyDocument(setPixelSelection(docRef.current, undefined));
  }, [applyDocument]);

  /**
   * The selection turned inside out.
   *
   * Inverting is the one selection operation with no closed form in the shape
   * model — the complement of an ellipse is not an ellipse — so it rasterises
   * to a channel, which is exactly the `mask` kind's reason for existing. The
   * result is a full-canvas grayscale PNG, which is also what redesign §3 says
   * a selection is.
   */
  const handleInvertSelection = useCallback(() => {
    const document_ = docRef.current;
    if (!document_.selection) return;

    const surface = selectionToMaskSurface(document_.selection, document_.canvas, {
      createSurface: domSurfaceFactory,
      bitmaps,
    });
    const ctx = surface?.getContext('2d');
    if (!surface || !ctx) {
      toast.error('That selection could not be inverted.');
      return;
    }

    const data = ctx.getImageData(0, 0, surface.width, surface.height);
    const pixels = data.data;
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = 255 - pixels[i];
      pixels[i + 1] = 255 - pixels[i + 1];
      pixels[i + 2] = 255 - pixels[i + 2];
      pixels[i + 3] = 255;
    }
    ctx.putImageData(data, 0, 0);

    const dataUrl = (surface as HTMLCanvasElement).toDataURL('image/png');
    applyDocument(setPixelSelection(document_, maskSelection(dataUrl, document_.canvas)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyDocument, bitmaps]);

  // ── Import ────────────────────────────────────────────────────────

  const openImport = useCallback((kind: 'ora' | 'svg') => {
    importKindRef.current = kind;
    const input = importInputRef.current;
    if (!input) return;
    input.accept = kind === 'ora' ? '.ora,image/openraster' : '.svg,image/svg+xml';
    // Cleared first so choosing the same file twice still fires `change`.
    input.value = '';
    input.click();
  }, []);

  /**
   * Opens an imported file **as this drawing**.
   *
   * A whole document replaces a whole document: an `.ora` and an `.svg` both
   * describe a canvas, a layer stack and a background, and merging one into an
   * existing drawing would have to discard whichever canvas size lost. It is a
   * single undo step, so the way back is ⌘Z rather than a confirmation dialog
   * nobody reads.
   */
  const handleImportFile = useCallback(async (file: File) => {
    try {
      if (importKindRef.current === 'ora') {
        const result = await readOra(file);
        applyDocument(setTitle(result.document, title));
        const first = flattenTree(result.document.root)
          .find((f) => f.node.id === result.selectedNodeId)
          ?? flattenTree(result.document.root).find((f) => f.node.type !== 'stack');
        setActiveLayerId(first?.node.id ?? '');
        setSelection(null);
        toast.success(result.fromManifest
          ? 'Opened with every layer editable.'
          : 'Opened as flat layers — OpenRaster stores no vector or text data.');
        return;
      }

      const markup = await file.text();
      const result = readSvg(markup, { title });
      applyDocument(setTitle(result.document, title));
      const first = flattenTree(result.document.root).find((f) => f.node.type !== 'stack');
      setActiveLayerId(first?.node.id ?? '');
      setSelection(null);
      if (result.skipped.length > 0) {
        toast.warning(`Imported. Not supported: ${result.skipped.join(', ')}.`);
      } else {
        toast.success('Imported as editable shapes.');
      }
    } catch (err) {
      if (err instanceof OraReadError || err instanceof SvgReadError) {
        toast.error(err.message);
        return;
      }
      toast.error('That file could not be imported.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyDocument, title]);

  // ── Selection-derived actions ─────────────────────────────────────

  const selectedNodes = useMemo(
    () => (selection?.kind === 'nodes'
      ? selection.ids.map((id) => findNode(doc.root, id)).filter((n): n is DrawingNode => n !== null)
      : []),
    [doc.root, selection],
  );

  const canGroup = selectedNodes.length > 1;
  const canUngroup = selectedNodes.length === 1 && selectedNodes[0].type === 'stack';

  const handleDelete = useCallback(() => {
    const current = selectionRef.current;
    if (!current) return;
    if (current.kind === 'objects') {
      applyDocument(removeObjects(docRef.current, current.layerId, current.ids));
    } else {
      let next = docRef.current;
      for (const id of current.ids) next = deleteNode(next, id);
      applyDocument(next);
    }
    setSelection(null);
  }, [applyDocument]);

  const handleDuplicate = useCallback(() => {
    const current = selectionRef.current;
    const document_ = docRef.current;
    if (!current) return;

    if (current.kind === 'objects') {
      const layer = findNode(document_.root, current.layerId);
      if (layer?.type !== 'vector') return;
      const copies = offsetCopies(layer.objects.filter((o) => current.ids.includes(o.id)));
      applyDocument(addObjects(document_, current.layerId, copies));
      setSelection({ kind: 'objects', layerId: current.layerId, ids: copies.map((c) => c.id) });
      return;
    }

    let next = document_;
    const ids: string[] = [];
    for (const id of current.ids) {
      const result = duplicateNode(next, id);
      next = result.doc;
      if (result.newId) ids.push(result.newId);
    }
    applyDocument(next);
    if (ids.length) setSelection({ kind: 'nodes', ids });
  }, [applyDocument]);

  /**
   * The selection on the system clipboard as well as the editor's own: a PNG any app can paste,
   * and — for a copy — a clip Docs and Slides can paste as a live embed. A cut writes the picture
   * alone, since what it names is about to be deleted and a live embed of it would show nothing.
   * Called straight from the gesture, so the clipboard is claimed before the PNG is rendered.
   */
  const copyToSystemClipboard = useCallback((live: boolean) => {
    const current = selectionRef.current;
    if (!current || !drawingId) return;
    const plan = selectionRender(docRef.current, current);
    if (!plan) return;
    const png = selectionToPng(plan, bitmapsRef.current);
    const write = live
      ? writeCanvasClip({
          v: 1, kind: 'drawing', fileId: drawingId, title, selection: current,
          width: plan.bounds.width, height: plan.bounds.height,
        }, png)
      : writeClipboardImage(png);
    write.catch(() => toast.error('Could not copy the selection to the clipboard'));
  }, [drawingId, title, toast]);

  const copySelection = useCallback(() => {
    const current = selectionRef.current;
    const document_ = docRef.current;
    if (!current) return;
    if (current.kind === 'objects') {
      const layer = findNode(document_.root, current.layerId);
      if (layer?.type !== 'vector') return;
      setClipboard({ kind: 'objects', objects: layer.objects.filter((o) => current.ids.includes(o.id)) });
      return;
    }
    setClipboard({
      kind: 'nodes',
      nodes: current.ids.map((id) => findNode(document_.root, id)).filter((n): n is DrawingNode => n !== null),
    });
  }, []);

  const handleCopy = useCallback(() => {
    copySelection();
    copyToSystemClipboard(true);
  }, [copySelection, copyToSystemClipboard]);

  const handleCut = useCallback(() => {
    copySelection();
    copyToSystemClipboard(false);
    handleDelete();
  }, [copySelection, copyToSystemClipboard, handleDelete]);

  const handlePaste = useCallback(() => {
    const board = clipboardRef.current;
    const document_ = docRef.current;
    if (!board) return;

    if (board.kind === 'objects') {
      const layerId = activeLayerRef.current;
      const layer = findNode(document_.root, layerId);
      if (layer?.type !== 'vector') return;
      const copies = offsetCopies(board.objects);
      applyDocument(addObjects(document_, layerId, copies));
      setSelection({ kind: 'objects', layerId, ids: copies.map((c) => c.id) });
      return;
    }

    // Cloned rather than inserted as-is: the clipboard holds the nodes that
    // were copied, and pasting twice must not put the same ids in the tree
    // twice — nor must cutting and pasting resurrect a node the delete removed.
    let next = document_;
    const ids: string[] = [];
    for (const node of board.nodes) {
      const copy = cloneNode(node);
      next = addNode(next, copy);
      ids.push(copy.id);
    }
    applyDocument(next);
    if (ids.length) setSelection({ kind: 'nodes', ids });
  }, [applyDocument]);

  const handleSelectAll = useCallback(() => {
    const document_ = docRef.current;
    const layer = findNode(document_.root, activeLayerRef.current);
    if (layer?.type === 'vector' && layer.objects.length > 0) {
      setSelection({ kind: 'objects', layerId: layer.id, ids: layer.objects.map((o) => o.id) });
      return;
    }
    const ids = document_.root.children.map((c) => c.id);
    setSelection(ids.length ? { kind: 'nodes', ids } : null);
  }, []);

  const handleToggleLock = useCallback(() => {
    const current = selectionRef.current;
    const document_ = docRef.current;
    if (!current) return;
    if (current.kind === 'objects') {
      const layer = findNode(document_.root, current.layerId);
      if (layer?.type !== 'vector') return;
      const anyLocked = layer.objects.some((o) => current.ids.includes(o.id) && o.locked);
      applyDocument(patchObjects(document_, current.layerId, current.ids, { locked: !anyLocked }));
      return;
    }
    const anyLocked = current.ids.some((id) => findNode(document_.root, id)?.locked);
    applyDocument(setNodesProps(document_, current.ids, { locked: !anyLocked }));
  }, [applyDocument]);

  const handleGroup = useCallback(() => {
    const current = selectionRef.current;
    if (current?.kind !== 'nodes' || current.ids.length < 2) return;
    const group = newGroup();
    applyDocument({ ...docRef.current, root: groupNodes(docRef.current.root, current.ids, group) });
    setSelection({ kind: 'nodes', ids: [group.id] });
  }, [applyDocument]);

  const handleUngroup = useCallback(() => {
    const current = selectionRef.current;
    if (current?.kind !== 'nodes' || current.ids.length !== 1) return;
    const group = findNode(docRef.current.root, current.ids[0]);
    if (group?.type !== 'stack') return;
    const childIds = group.children.map((c) => c.id);
    applyDocument({ ...docRef.current, root: ungroupNode(docRef.current.root, group.id) });
    setSelection(childIds.length ? { kind: 'nodes', ids: childIds } : null);
  }, [applyDocument]);

  /**
   * Reordering means two different things depending on what is selected: a
   * layer moves within its parent stack, and an object moves within its layer.
   * `delta` is negative for "forward", because index 0 is the top.
   */
  const reorder = useCallback((delta: number) => {
    const current = selectionRef.current;
    const document_ = docRef.current;
    if (!current) return;

    if (current.kind === 'nodes') {
      let next = document_;
      for (const id of current.ids) {
        next = { ...next, root: reorderWithinParent(next.root, id, delta) };
      }
      applyDocument(next);
      return;
    }

    const layer = findNode(document_.root, current.layerId);
    if (layer?.type !== 'vector') return;
    const objects = [...layer.objects];
    const indices = current.ids
      .map((id) => objects.findIndex((o) => o.id === id))
      .filter((i) => i >= 0)
      .sort((a, b) => (delta < 0 ? a - b : b - a));
    for (const from of indices) {
      const to = Math.max(0, Math.min(objects.length - 1, from + delta));
      if (to === from) continue;
      const [moved] = objects.splice(from, 1);
      objects.splice(to, 0, moved);
    }
    applyDocument(setLayerObjects(document_, layer.id, objects));
  }, [applyDocument]);

  // ── Keyboard ──────────────────────────────────────────────────────
  // None of these run while typing in a field (the command catalog says so).

  const toggleWorkspace = (key: 'rulers' | 'showGuides') => {
    const current = workspaceOf(docRef.current.workspace);
    applyDocument(setWorkspace(docRef.current, { [key]: !current[key] }));
  };
  useCommands({
    'drawing.tool.select': () => setTool('select'),
    'drawing.tool.node': () => setTool('node'),
    'drawing.tool.transform': () => setTool('transform'),
    'drawing.tool.pen': () => setTool('pen'),
    'drawing.tool.line': () => setTool('line'),
    'drawing.tool.rectangle': () => setTool('rectangle'),
    'drawing.tool.ellipse': () => setTool('ellipse'),
    'drawing.tool.text': () => setTool('text'),
    'drawing.tool.brush': () => setTool('brush'),
    'drawing.tool.pencil': () => setTool('pencil'),
    'drawing.tool.eraser': () => setTool('paint-eraser'),
    'drawing.tool.selectRect': () => setTool('select-rect'),
    'drawing.tool.lasso': () => setTool('lasso'),
    'drawing.delete': () => handleDelete(),
    'drawing.undo': () => handleUndo(),
    'drawing.redo': () => handleRedo(),
    'drawing.selectAll': () => handleSelectAll(),
    'drawing.copy': () => handleCopy(),
    'drawing.cut': () => handleCut(),
    'drawing.paste': () => handlePaste(),
    'drawing.invertSelection': () => handleInvertSelection(),
    'drawing.duplicate': () => handleDuplicate(),
    'drawing.deselectPixels': () => handleDeselectPixels(),
    'drawing.group': () => handleGroup(),
    'drawing.ungroup': () => handleUngroup(),
    'drawing.bringForward': () => reorder(-1),
    'drawing.sendBackward': () => reorder(1),
    'drawing.toggleGrid': () => applyDocument(setGrid(docRef.current, { visible: !docRef.current.grid.visible })),
    'drawing.toggleRulers': () => toggleWorkspace('rulers'),
    'drawing.toggleGuides': () => toggleWorkspace('showGuides'),
  });

  // ── Viewport ──────────────────────────────────────────────────────

  const transformRef = useRef<Transform>({ x: 0, y: 0, scale: 1 });

  const handleTransformChange = useCallback((t: Transform) => {
    transformRef.current = t;
    setZoom(Math.round(t.scale * 100));
  }, []);

  const handleZoomChange = useCallback((percent: number) => {
    const next = { ...transformRef.current, scale: percent / 100 };
    canvasRef.current?.setTransform(next);
  }, []);

  const handleFitToScreen = useCallback(() => canvasRef.current?.fitToScreen(), []);
  const handleZoomIn = useCallback(() => handleZoomChange(Math.min(1600, Math.round(zoom / 0.9))), [handleZoomChange, zoom]);
  const handleZoomOut = useCallback(() => handleZoomChange(Math.max(5, Math.round(zoom * 0.9))), [handleZoomChange, zoom]);

  // ── Images ────────────────────────────────────────────────────────

  const handleInsertImage = useCallback(async (result: ImagePickerResult) => {
    setShowImagePicker(false);
    const source = await rasterSourceFromImage(result.src, docRef.current.canvas);
    if (!source) {
      toast.error('That image could not be read.');
      return;
    }
    const name = result.name ?? 'Image';
    const layer = createRasterLayer(source, name);
    // Loaded here rather than with the editor, like the picker that calls this.
    const { driveImageRef } = await import('@/lib/driveImages');
    // The asset records *where* these pixels came from; the pixels themselves
    // are the layer's, which is what keeps the drawing viewable when the source
    // is not (`document/assets.ts`).
    const asset = createAsset({
      // A Drive image is recorded as the file it is, not the URL this session
      // happened to load it from — that URL carries the session's access token.
      uri: result.driveFileId ? driveImageRef(result.driveFileId) : result.src,
      name,
      dataUrl: source.dataUrl,
      width: source.width,
      height: source.height,
    });
    applyDocument(attachAsset(addNode(docRef.current, layer), layer.id, asset));
    setSelection({ kind: 'nodes', ids: [layer.id] });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyDocument]);

  /**
   * Re-fetches a linked asset and replaces the pixels of every layer using it.
   *
   * Every layer, not just the selected one: an asset is one source and two
   * layers pointing at it are two placements of the same image, so reloading
   * one and leaving the other showing last week's version would be the bug this
   * feature exists to prevent.
   *
   * The hash is rewritten on the way through, which is how "has the source
   * changed since?" stays answerable after a reload.
   */
  const handleReloadAsset = useCallback(async (assetId: string) => {
    const document_ = docRef.current;
    const asset = findAsset(document_.assets, assetId);
    if (!asset?.linked) return;

    // A Drive reference is resolved with this reader's own session (and
    // decrypted, for an encrypted file); anything else is fetched as it stands.
    const { resolveImageSrc } = await import('@/lib/driveImages');
    const source = await rasterSourceFromImage(await resolveImageSrc(asset.uri), document_.canvas);
    if (!source) {
      toast.error('That image could not be reloaded from its source.');
      return;
    }

    let next = patchAsset(docRef.current, assetId, {
      hash: hashDataUrl(source.dataUrl),
      width: source.width,
      height: source.height,
    });
    for (const { node } of flattenTree(next.root)) {
      if (node.type !== 'raster' || node.assetId !== assetId) continue;
      // The layer's own offset is kept: a reloaded image belongs where it was
      // placed, and re-centring it would move somebody's composition because
      // the source gained a pixel.
      next = setRasterSource(next, node.id, { ...source, x: node.source.x, y: node.source.y });
    }
    applyDocument(next);
    toast.success('Reloaded from the source.');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyDocument]);

  // ── Export ────────────────────────────────────────────────────────

  const handleExportPNG = useCallback(async (options: PngExportOptions) => {
    const blob = await canvasRef.current?.exportPNG({ scale: options.scale, background: options.background });
    if (blob) triggerDownload(blob, `${options.filename || 'drawing'}.png`);
  }, []);

  const handleExportSVG = useCallback((options: SvgExportOptions) => {
    const svg = canvasRef.current?.exportSVG({ background: options.background });
    if (svg) triggerDownload(new Blob([svg], { type: 'image/svg+xml' }), `${options.filename || 'drawing'}.svg`);
  }, []);

  const handleExportORA = useCallback(async (options: OraExportOptions) => {
    try {
      const renderer = createCanvasRenderer(docRef.current, {
        bitmaps,
        background: options.background,
      });
      // The active layer travels as OpenRaster's `selected` extension, so
      // reopening the package — here or in Krita — lands on the layer it was
      // saved from rather than on whichever one happens to be first.
      const blob = await writeOra(docRef.current, renderer, { selectedNodeId: activeLayerRef.current });
      triggerDownload(blob, `${options.filename || 'drawing'}.ora`);
    } catch {
      toast.error('That drawing could not be exported as OpenRaster.');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bitmaps]);

  // ── Title ─────────────────────────────────────────────────────────

  const handleTitleBlur = useCallback(() => {
    if (!drawingId || !title.trim()) return;
    drawingApi
      .saveDrawing(drawingId, { title })
      .then((meta) => { serverTitleRef.current = meta.title; })
      .catch(() => {});
    applyDocument(setTitle(docRef.current, title.trim()));
  }, [applyDocument, drawingId, title]);

  // ── Render ────────────────────────────────────────────────────────

  const workspace = workspaceOf(doc.workspace);

  if (loading) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh' }}>
        <Spinner size="lg" />
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100vh', gap: 16 }}>
        <p style={{ color: 'var(--color-neutral-500)' }}>{error}</p>
        <button onClick={exitEditor} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-primary)' }}>
          Go back
        </button>
      </div>
    );
  }

  const railPanels: RailPanel[] = [
    {
      id: 'layers',
      title: 'Layers',
      icon: <LayersIcon size={14} />,
      side: 'left',
      tour: 'drawing-layers',
      content: (
      <LayersPanel
        doc={doc}
        onDocumentChange={applyDocument}
        selection={selection}
        onSelectionChange={setSelection}
        activeLayerId={activeLayerId}
        onActiveLayerChange={setActiveLayerId}
        onAddImageLayer={() => setShowImagePicker(true)}
      />
      ),
    },
    {
      id: 'style',
      title: 'Style',
      icon: <Palette size={14} />,
      side: 'right',
      tour: 'drawing-style',
      content: (
      <StylePanel
        doc={doc}
        onDocumentChange={applyDocument}
        selection={selection}
        newObjectStyle={newObjectStyle}
        onNewObjectStyleChange={setNewObjectStyle}
        tool={tool}
        brush={brush}
        onBrushChange={setBrush}
        maskEditing={maskEditing}
        onMaskEditingChange={setMaskEditing}
        activeLayerId={activeLayerId}
        onReloadAsset={handleReloadAsset}
      />
      ),
    },
    {
      id: 'history',
      title: 'Version history',
      icon: <History size={14} />,
      side: 'right',
      content: drawingId ? (
        <VersionHistoryPanel
          fileId={drawingId}
          onRestore={() => {
            panels.close('history');
            window.location.reload();
          }}
        />
      ) : null,
    },
  ];

  return (
    <div className={styles.container}>
      <div className={styles.topBar}>
        <button className={styles.backBtn} onClick={exitEditor} aria-label="Go back">
          <ArrowLeft size={18} />
        </button>
        <EditorDocIcon app="drawing" />
        <DrawingMenuBar
          tool={tool}
          onToolChange={setTool}
          selectedCount={selectionCount(selection)}
          onUndo={handleUndo}
          onRedo={handleRedo}
          canUndo={canUndo}
          canRedo={canRedo}
          onSelectAll={handleSelectAll}
          onCut={handleCut}
          onCopy={handleCopy}
          onPaste={handlePaste}
          hasClipboard={clipboard !== null}
          onDelete={handleDelete}
          onDuplicate={handleDuplicate}
          onZoomIn={handleZoomIn}
          onZoomOut={handleZoomOut}
          onResetZoom={() => handleZoomChange(100)}
          onFitToScreen={handleFitToScreen}
          onToggleLock={handleToggleLock}
          onExport={() => setShowExport(true)}
          onVersionHistory={() => panels.open('history')}
          onAddImage={() => setShowImagePicker(true)}
          onGroup={handleGroup}
          onUngroup={handleUngroup}
          canGroup={canGroup}
          canUngroup={canUngroup}
          onBringForward={() => reorder(-1)}
          onSendBackward={() => reorder(1)}
          showGrid={doc.grid.visible}
          onToggleGrid={() => applyDocument(setGrid(doc, { visible: !doc.grid.visible }))}
          showRulers={workspace.rulers}
          onToggleRulers={() => applyDocument(setWorkspace(doc, { rulers: !workspace.rulers }))}
          showGuides={workspace.showGuides}
          onToggleGuides={() => applyDocument(setWorkspace(doc, { showGuides: !workspace.showGuides }))}
          lockGuides={workspace.lockGuides}
          onToggleLockGuides={() => applyDocument(setWorkspace(doc, { lockGuides: !workspace.lockGuides }))}
          snapToGuides={workspace.snap.guides}
          onToggleSnapGuides={() => applyDocument(setSnap(doc, { guides: !workspace.snap.guides }))}
          onClearGuides={() => applyDocument(clearGuides(doc))}
          guideCount={doc.guides.length}
          titleInputRef={titleInputRef}
          onImportOra={() => openImport('ora')}
          onImportSvg={() => openImport('svg')}
          onSelectAllPixels={handleSelectAllPixels}
          onDeselectPixels={handleDeselectPixels}
          onInvertSelection={handleInvertSelection}
          hasPixelSelection={Boolean(doc.selection)}
        />
        <input
          ref={titleInputRef}
          className={styles.titleInput}
          value={title}
          onChange={(e) => setTitleState(e.target.value)}
          onBlur={handleTitleBlur}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
          aria-label="Drawing title"
        />
        <EditorSaveState store={saveStateRef.current} />
        <EditorShellActions />
      </div>

      <div className={styles.editorBody}>
        <DrawingToolbar tool={tool} onToolChange={setTool} onAddImage={() => setShowImagePicker(true)} />
        <PanelRail
          panels={railPanels}
          sides={DRAWING_SIDES}
          layout={panels.layout}
          onLayoutChange={panels.setLayout}
          defaultExpanded={DRAWING_PANELS_OPEN}
          className={styles.panelHost}
        >
          <div className={styles.canvasArea}>
            <DrawingCanvas
              ref={canvasRef}
              doc={doc}
              onDocumentChange={applyDocument}
              tool={tool}
              onToolChange={setTool}
              selection={selection}
              onSelectionChange={setSelection}
              activeLayerId={activeLayerId}
              newObjectStyle={newObjectStyle}
              onTransformChange={handleTransformChange}
              bitmaps={bitmaps}
              brush={brush}
              maskEditing={maskEditing}
              initialTransform={doc.viewport}
            />
          </div>
        </PanelRail>
      </div>

      <StatusBar
        zoom={zoom}
        onZoomChange={handleZoomChange}
        onFitToScreen={handleFitToScreen}
        // Reported in the workspace's own units, which is the point of having
        // them: a poster is 42 × 59.4 cm and nobody checks that by dividing
        // 4961 pixels by the DPI.
        canvasSize={workspace.units === 'px'
          ? `${doc.canvas.width} × ${doc.canvas.height} px`
          : `${formatMeasure(doc.canvas.width, workspace.units, doc.canvas.dpi)} × ` +
            `${formatMeasure(doc.canvas.height, workspace.units, doc.canvas.dpi)}`}
        empty={isDocumentEmpty(doc)}
      />

      {showExport && (
        <ExportDialog
          doc={doc}
          onClose={() => setShowExport(false)}
          onExportPNG={handleExportPNG}
          onExportSVG={handleExportSVG}
          onExportORA={handleExportORA}
        />
      )}

      {showImagePicker && (
        <InsertImageDialog
          onInsert={handleInsertImage}
          onClose={() => setShowImagePicker(false)}
          title="Insert image layer"
          confirmLabel="Add layer"
        />
      )}

      {/* One input for both importers. A file picker is the browser's own
          dialog, so there is nothing to render per format — only the `accept`
          filter differs, and `openImport` sets it before opening. */}
      <input
        ref={importInputRef}
        type="file"
        hidden
        aria-hidden="true"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) handleImportFile(file);
        }}
      />

      <VersionConflictDialog
        guard={versionGuard}
        noun="drawing"
        onSave={() => { isDirtyRef.current = true; setSaveRequest((n) => n + 1); }}
      />
    </div>
  );
}
