'use client';

import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { ExportFormat, RasterSize } from './io/ExportDialog';
import { RASTER_SIZE_SCALE, exportPNGCropped, exportJPEGCropped, exportSVGCropped, triggerDownload, withDiagramSource } from './io/exportUtils';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEditorExit } from '@/lib/editorReturn';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Spinner, useToast, Modal, ModalHeader, ModalBody, ModalFooter, Button, PanelRail, type RailPanel, type RailSide, type RailSpec } from '@neutrino/ui';
import { Code2, Database, MessageSquare, Settings, Shapes, SlidersHorizontal, Sparkles } from 'lucide-react';
import { useRailState } from '@/lib/panelLayouts';
import {
  diagramsApi,
  extractDiagramText,
  DIAGRAM_CONTENT_FILENAME,
  type DiagramFormat,
} from '@neutrino/api-diagrams';
import { useUser } from '@neutrino/auth';
import { encryptionApi, type FileItem } from '@/lib/api';
import { indexOnSave } from '@/lib/searchIndexUpdate';
import { VersionConflictDialog } from '@/components/VersionConflictDialog';
import { useDiagramEditor } from './hooks/useDiagramEditor';
import { useLiveDiagram } from './hooks/useLiveDiagram';
import { serializeDiagram } from './live/diagramFile';
import { DiagramCanvas } from './DiagramCanvas';
import { DiagramToolbar } from './DiagramToolbar';
import { ShapePanel } from './ShapePanel';
import { PropertiesPanel } from './PropertiesPanel';
import { PagePanel } from './PagePanel';
import { svgAsImageDocument, svgDataUrl, svgPictureIndex } from './io/svgFormat';
import { pageToPng, selectionPage, selectionSize } from './io/selectionImage';
import { useDocumentPreview } from '@/hooks/useDocumentPreview';
import { blobToPreviewJpeg } from '@/lib/documentPreview';
import { writeCanvasClip } from '@/lib/canvasClipboard';
import { useFileTitle } from '@/lib/pageTitle';
import type { SaveAsOptions } from '@/components/SaveAsDialog';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';
import type { DiagramDocument, EditorSelection, SelectionMode, FreehandStroke, DiagramShape, DiagramConnector } from '../types';
import type { LayoutAlgorithm } from './layout/layoutEngine';
import { useCommands, useDismiss } from '@neutrino/commands';
import styles from './DiagramEditor.module.css';
import { useAccessRevocation } from '@/hooks/useAccessRevocation';

// Loaded when first opened.
const ShareDialog = dynamic(() => import('@/app/(apps)/drive/ShareDialog').then((m) => m.ShareDialog), { ssr: false });
const CommentsPanel = dynamic(() => import('./collab/CommentsPanel').then((m) => m.CommentsPanel), { ssr: false });
const DataPanel = dynamic(() => import('./data/DataPanel').then((m) => m.DataPanel), { ssr: false });
const ExportDialog = dynamic(() => import('./io/ExportDialog').then((m) => m.ExportDialog), { ssr: false });
const ImportDialog = dynamic(() => import('./io/ImportDialog').then((m) => m.ImportDialog), { ssr: false });
const MermaidPanel = dynamic(() => import('./developer/MermaidPanel').then((m) => m.MermaidPanel), { ssr: false });
const AiDiagramPanel = dynamic(() => import('./ai/AiDiagramPanel').then((m) => m.AiDiagramPanel), { ssr: false });
const SaveAsDialog = dynamic(() => import('@/components/SaveAsDialog').then((m) => m.SaveAsDialog), { ssr: false });

// ---------------------------------------------------------------------------
// Export region selection overlay
// ---------------------------------------------------------------------------

interface ExportRegionOverlayProps {
  onRegionSelected: (rect: { x: number; y: number; width: number; height: number }) => void;
  onCancel: () => void;
}

function ExportRegionOverlay({ onRegionSelected, onCancel }: ExportRegionOverlayProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const [selRect, setSelRect] = useState<{ x: number; y: number; width: number; height: number } | null>(null);

  useDismiss(() => onCancel());

  const getPos = (e: React.MouseEvent) => {
    const el = overlayRef.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    dragStart.current = getPos(e);
    setSelRect(null);
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!dragStart.current) return;
    const pos = getPos(e);
    setSelRect({
      x: Math.min(dragStart.current.x, pos.x),
      y: Math.min(dragStart.current.y, pos.y),
      width: Math.abs(pos.x - dragStart.current.x),
      height: Math.abs(pos.y - dragStart.current.y),
    });
  };

  const handleMouseUp = (e: React.MouseEvent) => {
    if (!dragStart.current) return;
    const pos = getPos(e);
    const rect = {
      x: Math.min(dragStart.current.x, pos.x),
      y: Math.min(dragStart.current.y, pos.y),
      width: Math.abs(pos.x - dragStart.current.x),
      height: Math.abs(pos.y - dragStart.current.y),
    };
    dragStart.current = null;
    if (rect.width > 4 && rect.height > 4) {
      onRegionSelected(rect);
    }
  };

  return (
    <div
      ref={overlayRef}
      className={styles.exportOverlay}
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
    >
      <div className={styles.exportOverlayHint}>
        Draw a rectangle to define the export area · Esc to cancel
      </div>
      {selRect && selRect.width > 0 && selRect.height > 0 && (
        <div
          className={styles.exportSelectionRect}
          style={{ left: selRect.x, top: selRect.y, width: selRect.width, height: selRect.height }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/** Diagrams' panels and the rails they start in — today's places. */
const DIAGRAM_SIDES: RailSide[] = ['left', 'right'];
const DIAGRAM_PANEL_SPEC: RailSpec = {
  sides: DIAGRAM_SIDES,
  panels: [
    { id: 'shapes', side: 'left' },
    { id: 'properties', side: 'right' },
    { id: 'data', side: 'right' },
    { id: 'comments', side: 'right' },
    { id: 'developer', side: 'right' },
    { id: 'ai', side: 'right' },
  ],
};
const DIAGRAM_PANELS_OPEN: Partial<Record<RailSide, string>> = { left: 'shapes', right: 'properties' };

/**
 * Drive's preview shows a diagram's first page, so that page is all its
 * signature holds: work on page three never redraws it.
 */
function firstDiagramPageSignature(doc: DiagramDocument): string {
  return JSON.stringify(doc.pages[0] ?? null);
}

/**
 * `/diagrams/editor` is one route, so opening another diagram only changes the `id`. The key makes
 * that a fresh editor, with nothing of the last file left in it to be shown over or saved into the
 * next one.
 */
export function DiagramEditor() {
  const diagramId = useSearchParams().get('id') ?? '';
  return <OpenDiagram key={diagramId} diagramId={diagramId} />;
}

function OpenDiagram({ diagramId }: { diagramId: string }) {
  const router = useRouter();
  const exitEditor = useEditorExit('/diagrams');
  useAccessRevocation(diagramId);
  const queryClient = useQueryClient();
  const currentUser = useUser();

  const [selection, setSelection] = useState<EditorSelection>({
    shapeIds: new Set(),
    connectorIds: new Set(),
  });
  const [mode, setMode] = useState<SelectionMode>('select');
  // Shapes on the left; properties, data, comments, developer and AI on the right, one at a time
  // as before — now tabs in rails (lib/panelLayouts.ts).
  const panels = useRailState('diagrams-editor', DIAGRAM_PANEL_SPEC, DIAGRAM_PANELS_OPEN);
  const [shapeConfigOpen, setShapeConfigOpen] = useState(false);
  const [showShareDialog, setShowShareDialog] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [pendingExport, setPendingExport] = useState<{ format: ExportFormat; filename: string; size: RasterSize; showGrid: boolean; bgColor: string } | null>(null);
  const [presentationMode, setPresentationMode] = useState(false);
  const [drawColor, setDrawColor] = useState('#1e293b');
  const [textDefaults, setTextDefaults] = useState({ fontSize: 14, fontFamily: 'Inter', textColor: '#111827' });
  const [title, setTitle] = useState('Untitled diagram');
  useFileTitle(title);
  const [titleEditing, setTitleEditing] = useState(false);
  const [saveAsFormat, setSaveAsFormat] = useState<DiagramFormat | null>(null);
  const canvasWrapperRef = useRef<HTMLDivElement>(null);

  const toast = useToast();

  // ── The document: loading, live editing, saving (`useLiveDiagram`) ─────────

  const titleRef = useRef(title);
  titleRef.current = title;
  const activePageIndexRef = useRef(0);
  const live = useLiveDiagram(diagramId, {
    activePageIndex: () => activePageIndexRef.current,
    onLoaded: ({ meta, document }) => {
      preview.loaded(firstDiagramPageSignature(document), !!meta.coverThumbnailUrl);
      // An SVG shows one page, and that is the page to reopen on — the file's picture and the
      // editor's canvas then agree.
      if (meta.format === 'svg') openOnPageRef.current = svgPictureIndex(document);
    },
    onSaved: ({ meta, content, document }) => {
      queryClient.invalidateQueries({ queryKey: ['diagrams'] });
      preview.saved(firstDiagramPageSignature(document), !!meta.coverThumbnailUrl);
      indexOnSave(currentUser?.id, {
        id: diagramId,
        type: 'diagram',
        title: titleRef.current,
        content: extractDiagramText(content),
      });
    },
  });
  // Which format the open file is stored in. Saving writes back what the file already is, or a
  // `.svg` in Drive would quietly start holding JSON.
  const format = live.meta?.format ?? 'diagram';
  // The file's name, whatever is in it, and again when somebody else is found to have renamed it.
  const storedTitle = live.meta?.title;
  useEffect(() => {
    if (storedTitle !== undefined) setTitle(storedTitle);
  }, [storedTitle]);
  const foreignSvg = live.status.state === 'foreign' ? live.status.svg : null;

  const editor = useDiagramEditor(live);
  activePageIndexRef.current = editor.activePageIndex;
  const activePageId = editor.document.pages[editor.activePageIndex]?.id ?? null;

  const openOnPageRef = useRef<number | null>(null);
  useEffect(() => {
    if (live.status.state !== 'ready' || openOnPageRef.current === null) return;
    editor.setActivePage(openOnPageRef.current);
    openOnPageRef.current = null;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live.status]);

  // Drive's picture of this diagram is its first page, drawn from the model
  // through the same SVG writer a copy uses — no handles, viewport or cursors.
  const editorDocRef = useRef(editor.document);
  editorDocRef.current = editor.document;
  const preview = useDocumentPreview(diagramId, {
    canEdit: live.canEdit,
    render: async () => {
      const first = editorDocRef.current.pages[0];
      return first ? blobToPreviewJpeg(await pageToPng(first, 1)) : null;
    },
  });

  // ── Save a copy, in either format ──────────────────────────────────────────
  //
  // A copy rather than a conversion: the open file keeps the format it is
  // stored in. Turning a `.svg` into a native diagram in place would rewrite a
  // file other things may be pointing at — a README, a shared link, an <img>
  // somewhere — and there is no route back from a mime type once the link is
  // broken. Saving beside it leaves both.

  const handleSaveAs = useCallback(
    async (target: DiagramFormat, opts: SaveAsOptions) => {
      const extension = target === 'svg' ? '.svg' : '.json';
      const filename = opts.filename.endsWith(extension)
        ? opts.filename
        : `${opts.filename}${extension}`;
      const content = await serializeDiagram(editor.document, target, editor.activePageIndex);

      if (opts.location === 'local') {
        triggerDownload(
          new Blob([content], {
            type: target === 'svg' ? 'image/svg+xml' : 'application/json',
          }),
          filename,
        );
        setSaveAsFormat(null);
        return;
      }

      // A copy is a new file, so it gets a key of its own rather than the open
      // file's — sharing a DEK between two files means revoking one revokes
      // both. Minted and registered here, and not left to the copy's own editor
      // to mint on first open (which is how `Duplicate` does it), because
      // nothing navigates to it: the body is written now or never.
      const { initSodium, loadKeyPair, generateFileKey, encryptFileKey, activeKeyVersion } =
        await import('@neutrino/e2e-crypto');
      await initSodium();
      const keyPair = currentUser?.id ? loadKeyPair(currentUser.id) : null;
      if (!keyPair || !currentUser?.id) {
        // Writing it in the clear is not the fallback: a copy of an encrypted
        // diagram is still the diagram.
        toast.warning(ENCRYPTION_WARNING_MESSAGE);
        return;
      }

      const copy = await diagramsApi.createDiagram({
        title: filename,
        folderId: opts.folderId ?? null,
        format: target,
      });
      const dek = generateFileKey();
      await encryptionApi.setFileKey(copy.id, {
        encryptedFileKey: encryptFileKey(dek, keyPair.publicKey),
        keyVersion: activeKeyVersion(currentUser.id) ?? undefined,
      });
      // `createDiagram` seeds a native file with a blank page and an SVG one
      // with nothing at all, so the real body is this write either way — and it
      // goes through the encrypted path, which is the only one that can seal it.
      await diagramsApi.autosaveEncryptedContent(
        copy.id,
        content,
        DIAGRAM_CONTENT_FILENAME[target],
        dek,
        { title: filename },
      );
      queryClient.invalidateQueries({ queryKey: ['diagrams'] });
      indexOnSave(currentUser?.id, {
        id: copy.id,
        type: 'diagram',
        title: filename,
        content: extractDiagramText(content),
      });
      setSaveAsFormat(null);
      toast.success(`Saved “${filename}” to Drive`);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor.document, editor.activePageIndex, currentUser?.id, queryClient],
  );

  // ── A foreign SVG: build a diagram around it rather than over it ───────────

  const traceSvgMutation = useMutation({
    mutationFn: async () => {
      if (!foreignSvg) return null;
      const created = await diagramsApi.createDiagram({ title: `${title} (Diagram)` });
      // Seeded through sessionStorage, exactly as `Duplicate` and the template
      // picker do it: the new diagram's own editor writes the first body, which
      // is the only path that encrypts it.
      try {
        sessionStorage.setItem(
          `neutrino:diagram-template:${created.id}`,
          JSON.stringify(svgAsImageDocument(foreignSvg)),
        );
      } catch {
        // sessionStorage unavailable — the diagram still opens, just blank
      }
      return created;
    },
    onSuccess: (created) => {
      if (created) router.push(`/diagrams/editor?id=${created.id}`);
    },
    onError: () => toast.error('Failed to create a diagram from this image'),
  });

  // ── Main menu: back / new / duplicate / delete ──────────────────────────────

  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  const handleBack = useCallback(async () => {
    // Any other failure must not keep someone in an editor they asked to leave.
    await live.save();
    if (live.guard.inConflict()) return;
    exitEditor();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exitEditor, live.save]);

  const handleNewDiagram = useCallback(() => {
    router.push('/diagrams');
  }, [router]);

  const duplicateMutation = useMutation({
    mutationFn: async () => {
      const newDiagram = await diagramsApi.createDiagram({ title: `${title} (Copy)` });
      // Seed the copy's starter content the same way a template does — client-side,
      // so it goes through the new diagram's own encrypted autosave path once its
      // editor loads, rather than a plaintext server-side write.
      try {
        sessionStorage.setItem(`neutrino:diagram-template:${newDiagram.id}`, JSON.stringify(editor.document));
      } catch {
        // sessionStorage unavailable — the copy still opens, just blank
      }
      return newDiagram;
    },
    onSuccess: (newDiagram) => {
      router.push(`/diagrams/editor?id=${newDiagram.id}`);
    },
    onError: () => toast.error('Failed to duplicate diagram'),
  });

  const deleteMutation = useMutation({
    mutationFn: async () => {
      if (!diagramId) return;
      await diagramsApi.deleteDiagram(diagramId);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['diagrams'] });
      exitEditor();
    },
    onError: () => toast.error('Failed to delete diagram'),
  });

  // Apply a template's starter content, stashed in sessionStorage by the
  // "New diagram" picker for a freshly created (still-blank) diagram.
  // Applied client-side and saved through the normal encrypted autosave path
  // rather than seeded server-side, which would write the starter content in
  // the clear — the server holds no DEK, so it cannot encrypt what it seeds.
  useEffect(() => {
    if (!diagramId || live.status.state !== 'ready') return;
    const key = `neutrino:diagram-template:${diagramId}`;
    const raw = sessionStorage.getItem(key);
    if (!raw) return;
    sessionStorage.removeItem(key);
    try {
      editor.setDocument(JSON.parse(raw) as DiagramDocument);
      void live.save();
    } catch {
      // Malformed payload — leave the diagram blank.
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diagramId, live.status]);

  // ── Keyboard shortcuts ─────────────────────────────────────────────────────
  // None of these run while typing in a field (the command catalog says so).

  useCommands({
    'diagrams.undo': () => editor.undo(),
    'diagrams.redo': () => editor.redo(),
    'diagrams.delete': () => {
      if (selection.shapeIds.size > 0) {
        editor.removeShapes(Array.from(selection.shapeIds));
        setSelection({ shapeIds: new Set(), connectorIds: new Set() });
      }
      if (selection.connectorIds.size > 0) {
        editor.removeConnectors(Array.from(selection.connectorIds));
        setSelection({ shapeIds: new Set(), connectorIds: new Set() });
      }
    },
    // The selection as a picture any app can paste, and as a clip Docs and Slides can paste
    // live. Silent when nothing is selected, so ⌘C on an empty canvas does what it always did.
    'diagrams.copy': () => {
      const page = editor.document.pages[editor.activePageIndex];
      if (!page || !diagramId || selection.shapeIds.size === 0) return;
      const shapeIds = Array.from(selection.shapeIds);
      const picked = selectionPage(page, shapeIds);
      writeCanvasClip(
        { v: 1, kind: 'diagram', fileId: diagramId, title, pageIndex: editor.activePageIndex, shapeIds, ...selectionSize(picked) },
        pageToPng(picked),
      ).catch(() => toast.error('Could not copy the selection to the clipboard'));
    },
    'diagrams.duplicate': () => {
      if (selection.shapeIds.size > 0) {
        const newIds = editor.duplicateShapes(Array.from(selection.shapeIds));
        setSelection({ shapeIds: new Set(newIds), connectorIds: new Set() });
      }
    },
    'diagrams.selectAll': () => {
      const page = editor.document.pages[editor.activePageIndex];
      if (page) {
        setSelection({
          shapeIds: new Set(page.shapes.map((s) => s.id)),
          connectorIds: new Set(page.connectors.map((c) => c.id)),
        });
      }
    },
    'diagrams.tool.select': () => setMode('select'),
    'diagrams.tool.pan': () => setMode('pan'),
    'diagrams.tool.text': () => setMode('text'),
  });

  // Escape leaves presentation mode, else drops the selection — but not while typing in a
  // shape's label, which handles its own Escape.
  useDismiss(() => {
    if (presentationMode) {
      setPresentationMode(false);
      return;
    }
    setSelection({ shapeIds: new Set(), connectorIds: new Set() });
    setMode('select');
  }, true, { whileTyping: false });

  // ── Fit to screen ─────────────────────────────────────────────────────────

  const handleFitToScreen = useCallback(() => {
    const wrapper = canvasWrapperRef.current;
    if (!wrapper) return;
    const canvasWidth = wrapper.clientWidth;
    const canvasHeight = wrapper.clientHeight;
    const page = editor.document.pages[editor.activePageIndex] ?? editor.document.pages[0];
    const shapes = page?.shapes ?? [];

    if (shapes.length === 0) {
      editor.setViewport({ zoom: 1, x: 0, y: 0 });
      return;
    }

    const minX = Math.min(...shapes.map((s) => s.x));
    const minY = Math.min(...shapes.map((s) => s.y));
    const maxX = Math.max(...shapes.map((s) => s.x + s.width));
    const maxY = Math.max(...shapes.map((s) => s.y + s.height));

    const padding = 48;
    const zoom = Math.min(
      (canvasWidth - padding * 2) / (maxX - minX),
      (canvasHeight - padding * 2) / (maxY - minY),
      4,
    );

    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    editor.setViewport({ zoom, x: canvasWidth / 2 / zoom - cx, y: canvasHeight / 2 / zoom - cy });
  }, [editor]);

  // ── Derived values (must be before early returns) ─────────────────────────

  const activePage = editor.document.pages[editor.activePageIndex] ?? editor.document.pages[0];
  const selectedShape = activePage
    ? (activePage.shapes.find((s) => selection.shapeIds.has(s.id)) ?? null)
    : null;

  // Helper: remove strokes whose path passes near a point
  const handleRemoveStrokesUnder = useCallback((x: number, y: number, radius: number) => {
    const page = editor.document.pages[editor.activePageIndex] ?? editor.document.pages[0];
    if (!page?.strokes) return;
    const toRemove = page.strokes
      .filter((stroke) => {
        for (let i = 0; i < stroke.points.length - 1; i += 2) {
          const dx = stroke.points[i] - x;
          const dy = stroke.points[i + 1] - y;
          if (Math.sqrt(dx * dx + dy * dy) < radius) return true;
        }
        return false;
      })
      .map((s) => s.id);
    if (toRemove.length > 0) editor.removeStrokes(toRemove);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor.document, editor.activePageIndex, editor.removeStrokes]);

  // ── Rendering ──────────────────────────────────────────────────────────────

  if (!diagramId) {
    router.replace('/diagrams');
    return null;
  }

  if (live.status.state === 'loading') {
    return (
      <div className={styles.loading}>
        <Spinner size="lg" />
      </div>
    );
  }

  // Not a blank canvas: whatever is drawn on that would be saved over the file.
  if (live.status.state === 'error') {
    return (
      <div className={styles.foreign}>
        <p className={styles.foreignBody}>{live.status.message}</p>
        <div className={styles.foreignActions}>
          <Button variant="primary" onClick={() => window.location.reload()}>Reload</Button>
          <Button variant="secondary" onClick={exitEditor}>Back to Diagrams</Button>
        </div>
      </div>
    );
  }

  // An SVG that this editor did not write. Shown rather than opened: the canvas
  // has nothing to load from it, and every path out of the canvas ends in a
  // write to the file. Building a diagram *around* it is the way forward, and
  // it leaves the original alone.
  if (foreignSvg) {
    return (
      <div className={styles.foreign}>
        {/* As an image, never as markup in the page — see `svgDataUrl`. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className={styles.foreignPreview} src={svgDataUrl(foreignSvg)} alt={title} />
        <h2 className={styles.foreignTitle}>{title}</h2>
        <p className={styles.foreignBody}>
          This SVG was not created in Diagrams, so there are no shapes or connectors to
          edit — only the finished picture. Neutrino will not save over it.
        </p>
        <div className={styles.foreignActions}>
          <Button
            variant="primary"
            onClick={() => traceSvgMutation.mutate()}
            disabled={traceSvgMutation.isPending}
          >
            {traceSvgMutation.isPending ? 'Creating…' : 'Create a diagram from this image'}
          </Button>
          <Button variant="secondary" onClick={exitEditor}>
            Back to Diagrams
          </Button>
        </div>
      </div>
    );
  }

  if (presentationMode) {
    return (
      <div className={styles.presentation}>
        <div className={styles.presentationHint}>Press Esc to exit presentation mode</div>
        {activePage && (
          <DiagramCanvas
            page={activePage}
            viewport={editor.document.viewport}
            selection={{ shapeIds: new Set(), connectorIds: new Set() }}
            mode="pan"
            remoteUsers={[]}
            onSelect={() => {}}
            onModeChange={() => {}}
            onViewportChange={(v) => editor.setViewport(v)}
            onShapeMove={() => {}}
            onShapeResize={() => {}}
            onShapeLabel={() => {}}
            onAddShape={() => {}}
            onConnectorUpdate={() => {}}
            onAddConnector={() => {}}
            onCanvasMouseMove={() => {}}
            onAddStroke={() => {}}
            onRemoveStrokesUnder={() => {}}
          />
        )}
      </div>
    );
  }

  const railPanels: RailPanel[] = [
    {
      id: 'shapes',
      title: 'Shapes',
      icon: <Shapes size={14} />,
      side: 'left',
      tour: 'diagrams-shapes',
      actions: (
        <button type="button" className={styles.panelAction} onClick={() => setShapeConfigOpen(true)} aria-label="Configure shape libraries" title="Configure libraries">
          <Settings size={13} />
        </button>
      ),
      content: (
        <ShapePanel
          configOpen={shapeConfigOpen}
          onConfigOpenChange={setShapeConfigOpen}
          onAddShape={(type, label, dataUrl) => {
            const { x: vx, y: vy, zoom } = editor.document.viewport;
            // Place at visible center (assumes ~900×600 canvas area)
            const cx = 450 / zoom - vx;
            const cy = 300 / zoom - vy;
            const extraData = dataUrl ? { imageUrl: dataUrl } : undefined;
            const id = editor.addShape(type, cx, cy, undefined, undefined, extraData);
            if (label) editor.updateShape(id, { label });
            setSelection({ shapeIds: new Set([id]), connectorIds: new Set() });
            setMode('select');
          }}
        />
      ),
    },
    {
      id: 'properties',
      title: 'Properties',
      icon: <SlidersHorizontal size={14} />,
      side: 'right',
      content: (
        <PropertiesPanel
          selection={selection}
          page={activePage}
          onShapeUpdate={(id, changes) => editor.updateShape(id, changes)}
          onConnectorUpdate={(id, changes) => editor.updateConnector(id, changes)}
        />
      ),
    },
    {
      id: 'data',
      title: 'Data',
      icon: <Database size={14} />,
      side: 'right',
      content: (
        <DataPanel
          selectedShape={selectedShape}
          onImport={(rows, labelField) => editor.importData(rows, labelField)}
          onUpdateBinding={(id, binding) => editor.updateDataBinding(id, binding)}
          onUpdateRules={(id, rules) => editor.updateConditionalRules(id, rules)}
        />
      ),
    },
    { id: 'comments', title: 'Comments', icon: <MessageSquare size={14} />, side: 'right', content: <CommentsPanel diagramId={diagramId} /> },
    {
      id: 'developer',
      title: 'Developer',
      icon: <Code2 size={14} />,
      side: 'right',
      content: activePage ? (
        <MermaidPanel
          page={activePage}
          onApplyShapes={(shapes, connectors) => {
            editor.removeShapes(activePage.shapes.map((s) => s.id));
            editor.removeConnectors(activePage.connectors.map((c) => c.id));
            shapes.forEach((s) => editor.addShape(s.type, s.x, s.y, s.width, s.height));
            const pageAfter = editor.document.pages[editor.activePageIndex] ?? editor.document.pages[0];
            pageAfter.shapes.forEach((s, i) => {
              if (shapes[i]) editor.updateShape(s.id, { label: shapes[i].label, style: shapes[i].style });
            });
          }}
          onRunLayout={() => editor.runLayout('hierarchical')}
        />
      ) : null,
    },
    {
      id: 'ai',
      title: 'AI',
      icon: <Sparkles size={14} />,
      side: 'right',
      tour: 'diagrams-ai',
      content: activePage ? (
        <AiDiagramPanel
          activePage={activePage}
          // One call, so the connectors land with the shapes they name and the whole
          // generated diagram comes back off a single undo.
          onInsertGenerated={(shapes, connectors) => editor.insertElements(shapes, connectors)}
          onAddShapes={(shapes) => {
            shapes.forEach((s) => {
              const id = editor.addShape(s.type, s.x, s.y, s.width, s.height);
              editor.updateShape(id, { label: s.label, style: s.style });
            });
          }}
          onSetSelection={(ids) => setSelection({ shapeIds: new Set(ids), connectorIds: new Set() })}
          onRunLayout={() => editor.runLayout('hierarchical')}
        />
      ) : null,
    },
  ];

  return (
    <div className={styles.root}>
      {/* Top toolbar */}
      <DiagramToolbar
        title={title}
        titleEditing={titleEditing}
        onTitleClick={() => setTitleEditing(true)}
        onTitleChange={setTitle}
        onTitleBlur={() => {
          setTitleEditing(false);
          if (diagramId) diagramsApi.saveDiagram(diagramId, { title });
        }}
        mode={mode}
        onModeChange={setMode}
        canUndo={editor.canUndo}
        canRedo={editor.canRedo}
        onUndo={editor.undo}
        onRedo={editor.redo}
        onSave={() => { void live.save(); }}
        isSaving={live.isSaving}
        onToggleComments={() => panels.toggle('comments')}
        showComments={panels.isOpen('comments')}
        onToggleData={() => panels.toggle('data')}
        showData={panels.isOpen('data')}
        onToggleDeveloper={() => panels.toggle('developer')}
        showDeveloper={panels.isOpen('developer')}
        onToggleAi={() => panels.toggle('ai')}
        showAi={panels.isOpen('ai')}
        onExport={() => setShowExport(true)}
        onImport={() => setShowImport(true)}
        onRunLayout={(alg) => editor.runLayout(alg)}
        onPresentation={() => setPresentationMode(true)}
        selection={selection}
        onAlign={(dir) => editor.align(Array.from(selection.shapeIds), dir)}
        onDistribute={(axis) => editor.distribute(Array.from(selection.shapeIds), axis)}
        onBringForward={() => { editor.bringForward(Array.from(selection.shapeIds)); Array.from(selection.connectorIds).forEach((id) => editor.updateConnector(id, { zIndex: 1 })); }}
        onSendBackward={() => { editor.sendBackward(Array.from(selection.shapeIds)); Array.from(selection.connectorIds).forEach((id) => editor.updateConnector(id, { zIndex: 0 })); }}
        onBringToFront={() => { editor.bringToFront(Array.from(selection.shapeIds)); Array.from(selection.connectorIds).forEach((id) => editor.updateConnector(id, { zIndex: 1 })); }}
        onSendToBack={() => { editor.sendToBack(Array.from(selection.shapeIds)); Array.from(selection.connectorIds).forEach((id) => editor.updateConnector(id, { zIndex: 0 })); }}
        remoteUsers={live.remoteUsers}
        onShare={() => setShowShareDialog(true)}
        drawColor={drawColor}
        onDrawColorChange={setDrawColor}
        textDefaults={textDefaults}
        onTextDefaultsChange={(changes) => setTextDefaults((prev) => ({ ...prev, ...changes }))}
        onBack={handleBack}
        onNewDiagram={handleNewDiagram}
        format={format}
        onSaveAs={setSaveAsFormat}
        onDuplicate={() => duplicateMutation.mutate()}
        onDeleteClick={() => setShowDeleteConfirm(true)}
      />

      <div className={styles.workspace}>
        <PanelRail
          panels={railPanels}
          sides={DIAGRAM_SIDES}
          layout={panels.layout}
          onLayoutChange={panels.setLayout}
          defaultExpanded={DIAGRAM_PANELS_OPEN}
          className={styles.panelHost}
        >
          {/* Center: infinite canvas */}
          <div className={styles.canvasWrapper} ref={canvasWrapperRef} data-tour="diagrams-canvas">
            {pendingExport && (
              <ExportRegionOverlay
                onRegionSelected={async (rect) => {
                  const container = canvasWrapperRef.current;
                  const { format, filename, size, showGrid, bgColor } = pendingExport;
                  setPendingExport(null);
                  if (!container) return;
                  const scale = RASTER_SIZE_SCALE[size];
                  if (format === 'png') {
                    const blob = await exportPNGCropped(container, rect.x, rect.y, rect.width, rect.height, scale, showGrid, bgColor);
                    triggerDownload(blob, `${filename}.png`);
                  } else if (format === 'jpeg') {
                    const blob = await exportJPEGCropped(container, rect.x, rect.y, rect.width, rect.height, scale, showGrid, bgColor);
                    triggerDownload(blob, `${filename}.jpeg`);
                  } else if (format === 'svg') {
                    const svg = exportSVGCropped(container, rect.x, rect.y, rect.width, rect.height, bgColor, showGrid);
                    triggerDownload(
                      new Blob([withDiagramSource(svg, editor.document)], { type: 'image/svg+xml' }),
                      `${filename}.svg`,
                    );
                  }
                }}
                onCancel={() => setPendingExport(null)}
              />
            )}
            {activePage && (
              <DiagramCanvas
                page={activePage}
                viewport={editor.document.viewport}
                selection={selection}
                mode={mode}
                remoteUsers={live.remoteUsers.filter((u) => u.pageId === activePageId)}
                onSelect={(sel) => setSelection(sel)}
                onModeChange={setMode}
                onViewportChange={(v) => editor.setViewport(v)}
                onShapeMove={(id, x, y) => editor.updateShape(id, { x, y })}
                onShapeResize={(id, x, y, w, h) =>
                  editor.updateShape(id, { x, y, width: w, height: h })
                }
                onShapeLabel={(id, label) => editor.updateShape(id, { label })}
                onAddShape={(type, x, y, extraData) => {
                  const styleOverride = type === 'text'
                    ? { fontSize: textDefaults.fontSize, fontFamily: textDefaults.fontFamily, textColor: textDefaults.textColor }
                    : undefined;
                  const id = editor.addShape(type, x, y, undefined, undefined, extraData, styleOverride);
                  setSelection({ shapeIds: new Set([id]), connectorIds: new Set() });
                  setMode('select');
                  return id;
                }}
                onConnectorUpdate={(id, changes) => editor.updateConnector(id, changes)}
                onAddConnector={(sourceId, targetId, startX, startY, endX, endY, sourcePort, targetPort) => {
                  const id = editor.addConnector('straight', sourceId, targetId, startX, startY, endX, endY, sourcePort, targetPort);
                  setSelection({ shapeIds: new Set(), connectorIds: new Set([id]) });
                }}
                onCanvasMouseMove={(pos) => live.sendCursor(pos, activePageId)}
                onAddStroke={(stroke: FreehandStroke) => editor.addStroke(stroke)}
                onRemoveStrokesUnder={handleRemoveStrokesUnder}
                drawColor={drawColor}
              />
            )}
          </div>
        </PanelRail>
      </div>

      {/* Bottom: page tabs + zoom */}
      <PagePanel
        pages={editor.document.pages}
        activeIndex={editor.activePageIndex}
        onSelect={editor.setActivePage}
        onAdd={editor.addPage}
        onRemove={(id) => editor.removePage(id)}
        onRename={(id, name) => editor.renamePage(id, name)}
        zoom={Math.round(editor.document.viewport.zoom * 100)}
        onZoomChange={(pct) => editor.setViewport({ zoom: pct / 100 })}
        onFitToScreen={handleFitToScreen}
      />

      {showShareDialog && (
        <ShareDialog
          resource={{ id: diagramId, name: title } as unknown as FileItem}
          resourceType="file"
          onClose={() => setShowShareDialog(false)}
        />
      )}

      <Modal open={showDeleteConfirm} onClose={() => setShowDeleteConfirm(false)} size="sm">
        <ModalHeader title={`Delete "${title}"?`} onClose={() => setShowDeleteConfirm(false)} />
        <ModalBody>This action cannot be undone.</ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={() => setShowDeleteConfirm(false)}>Cancel</Button>
          <Button
            variant="danger"
            onClick={() => { setShowDeleteConfirm(false); deleteMutation.mutate(); }}
            disabled={deleteMutation.isPending}
          >
            Delete
          </Button>
        </ModalFooter>
      </Modal>

      {showExport && activePage && (
        <ExportDialog
          document={editor.document}
          activePage={activePage}
          canvasContainer={canvasWrapperRef.current}
          title={title}
          onClose={() => setShowExport(false)}
          onExportWithRegion={(format, filename, size, showGrid, bgColor) => {
            setPendingExport({ format, filename, size, showGrid, bgColor });
            setShowExport(false);
          }}
        />
      )}

      {saveAsFormat && (
        <SaveAsDialog
          defaultFilename={`${title || 'Untitled diagram'}.${saveAsFormat === 'svg' ? 'svg' : 'json'}`}
          format={saveAsFormat === 'svg' ? 'svg' : 'ndiagram'}
          onSave={(opts) => handleSaveAs(saveAsFormat, opts)}
          onClose={() => setSaveAsFormat(null)}
        />
      )}

      {showImport && (
        <ImportDialog
          onImportDocument={(doc) => { editor.setDocument(doc); setShowImport(false); }}
          onImportShapes={(shapes: DiagramShape[], connectors: DiagramConnector[]) => {
            shapes.forEach((s) => {
              const id = editor.addShape(s.type, s.x, s.y, s.width, s.height);
              editor.updateShape(id, { label: s.label, style: s.style });
            });
            connectors.forEach((c) => {
              editor.addConnector(c.type, c.sourceId, c.targetId);
            });
            setShowImport(false);
          }}
          onClose={() => setShowImport(false)}
        />
      )}

      <VersionConflictDialog guard={live.guard} noun="diagram" onSave={() => { void live.save(); }} />
    </div>
  );
}
