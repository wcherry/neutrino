'use client';

import { EditorDocIcon, EditorSaveState } from '@/components/editorChrome/EditorTitle';
import { EditorShellActions } from '@/components/editorChrome/EditorShellActions';
import { ToolbarItems, type ToolDef } from '@/components/editorChrome/ToolbarItems';
import React, {
  useState,
  useCallback,
  useRef,
  useEffect,
} from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { useEditorExit } from '@/lib/editorReturn';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft, Download, Plus, Trash2, Type, Square, Circle, ChevronDown, Play, Presentation, Copy, AlignLeft, AlignCenter, AlignRight, AlignJustify, Minus, ChevronUp, LayoutTemplate, Zap, Upload, ArrowRight, ArrowUp, ArrowDown, ArrowUpToLine, ArrowDownToLine, ZoomIn, Layers, Sun, RotateCcw, Box, Images, Grid, ChevronsRight, Eraser, Video, Table2, ImageIcon, List, ListOrdered, ArrowUpDown, Network, Pencil, Eye, Palette, PlusSquare, Stamp,
  Bold, Baseline,
} from 'lucide-react';
import {
  Button,
  Toolbar as RichTextToolbar,
  ToolbarGroup,
  ToolbarDivider,
  ToolbarButton,
  ToolbarSelect,
  ColorPickerPopover,
  FontSizeInput,
  ZoomSlider,
  ShareButton,
  useToast,
  PanelRail,
  type RailPanel,
  type RailSide,
  type RailSpec,
} from '@neutrino/ui';
import { useRailState } from '@/lib/panelLayouts';
import { useUser } from '@neutrino/auth';
import { measurePhase } from '@neutrino/utils';
import {
  slidesApi, driveReadBytes, driveAutosaveEncryptedBytes, mintFileKey, canEncryptFor,
  extractSlideText, storageApi, filesystemApi, type FileItem,
} from '@/lib/api';
import { indexOnSave } from '@/lib/searchIndexUpdate';
import { useContentVersionGuard } from '@/hooks/useContentVersionGuard';
import { VersionConflictDialog } from '@/components/VersionConflictDialog';
import { officeAppForFile, withOoxmlExtension, stripOoxmlExtension, isTemplateFile } from '@/lib/officeFormats';
import { setPackageKind, type PackageKind } from '@/lib/ooxml/packageKind';
import { TemplateBadge, UseTemplateButton } from '@/components/editorChrome/TemplateControls';
import dynamic from 'next/dynamic';
import { looksLikeOoxml, packNeutrinoModel, readNeutrinoModel } from '@/lib/ooxmlContainer';
import { ShareDialog } from '@/app/(apps)/drive/ShareDialog';
import { useSlidePresence } from '@/hooks/useSlidePresence';
import { useEncryptedDocumentContent } from '@/hooks/useEncryptedDocumentContent';
import { decryptFile, isUnlocked } from '@neutrino/e2e-crypto';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';
import type { SlideTheme, CreateThemeRequest, UpdateThemeRequest } from '@neutrino/api-slides';
import { ThemeEditorDialog, type ThemeEditorMode } from './ThemeEditorDialog';
import { useSpellCheck } from '@/hooks/useSpellCheck';
import { useAvailableFonts } from '@/hooks/useAvailableFonts';
import { useSheetPasteInterceptor, PasteChoiceDialog } from '@neutrino/sheet-embed';
import type { SheetEmbedAttrsShape, CellValue } from '@neutrino/sheet-embed';
import { InsertSheetDialog } from './InsertSheetDialog';
import { InsertImageDialog } from '@/components/InsertImageDialog';
import { driveImageRef, uploadAttachment } from '@/lib/driveImages';
import { useRichPaste } from '@/hooks/useRichPaste';
import type { CanvasClip } from '@/lib/canvasClipboard';
import { InsertDiagramDialog } from './InsertDiagramDialog';
import { HamburgerMenu } from './MenuBar';

// ── Domain modules ────────────────────────────────────────────────────────────
import type {
  TextStyle,
  ElementAnimation,
  TextElement,
  ShapeElement,
  LineElement,
  VideoElement,
  ImageElement,
  DiagramElement,
  SlideElement,
  SlideBackground,
  Slide,
  Theme,
  SlideMaster,
  SlidePresentation,
} from './slideEditorTypes';
import {
  DEFAULT_THEME,
  SHAPE_CATALOG,
  SHAPE_GROUPS,
  LINE_CATALOG,
  SLIDE_LAYOUTS,
  makeDefaultPresentation,
  makeDefaultMaster,
  uid,
} from './slideEditorConstants';
import { slideBackgroundStyle, dbThemeToTheme, getVideoEmbedInfo, fitOnSlide } from './slideEditorHelpers';
import { exportAsPptx, exportAsPptxBytes } from './pptxExport';
import { exportAsPdf } from './pdfExport';
import FillPicker from './FillPicker';
import SlideCanvas from './SlideCanvas';
import SlideThumbnail from './SlideThumbnail';
import { useDocumentPreview } from '@/hooks/useDocumentPreview';
import { renderElementPreview } from '@/lib/documentPreview';
import PresenterView from './PresenterView';
import { LayoutPreview, ThemePreview } from './slideEditorPreviews';
import { useCommand, useKeyHandler } from '@neutrino/commands';
import styles from './page.module.css';
import { useAccessRevocation } from '@/hooks/useAccessRevocation';

// ── Constants ─────────────────────────────────────────────────────────────────

const FONT_SIZES = [8, 10, 12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 48, 60, 72, 96];

// ── Re-exports ────────────────────────────────────────────────────────────────
export type { TextStyle, ElementAnimation, TextElement, ShapeElement, VideoElement, ImageElement, SheetEmbedElement, DiagramElement, SlideElement, SlideBackground, Slide, Theme, SlideMaster, SlidePresentation } from './slideEditorTypes';
// importFromPptx is intentionally NOT re-exported here so that pptxImport (and
// its jszip dependency) stays out of the initial bundle. Callers that need it
// should use: const { importFromPptx } = await import('./pptxImport')

// ── Line spacing menu ─────────────────────────────────────────────────────────

const LINE_SPACING_PRESETS = [
  { value: 1, label: 'Single' },
  { value: 1.15, label: '1.15' },
  { value: 1.5, label: '1.5' },
  { value: 2, label: 'Double' },
];

function LineSpacingMenu({
  lineHeight,
  spaceBefore,
  spaceAfter,
  fontSize,
  onChangeLineHeight,
  onChangeSpaceBefore,
  onChangeSpaceAfter,
}: {
  lineHeight: number | undefined;
  spaceBefore: number | undefined;
  spaceAfter: number | undefined;
  fontSize: number;
  onChangeLineHeight: (lh: number) => void;
  onChangeSpaceBefore: (pt: number) => void;
  onChangeSpaceAfter: (pt: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const currentLH = lineHeight ?? 1.15;
  const spaceAmount = Math.round(fontSize);
  const hasSpaceBefore = (spaceBefore ?? 0) > 0;
  const hasSpaceAfter = (spaceAfter ?? 0) > 0;

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <ToolbarButton active={open} onClick={() => setOpen((v) => !v)} title="Line & paragraph spacing">
        <ArrowUpDown size={15} />
      </ToolbarButton>
      {open && (
        <div className={styles.lineSpacingDropdown}>
          {LINE_SPACING_PRESETS.map((p) => (
            <button
              key={p.value}
              className={styles.lineSpacingItem}
              onClick={() => { onChangeLineHeight(p.value); setOpen(false); }}
            >
              <span className={styles.lineSpacingCheck}>
                {Math.abs(currentLH - p.value) < 0.01 ? '✓' : ''}
              </span>
              {p.label}
            </button>
          ))}
          <div className={styles.lineSpacingDivider} />
          <button
            className={styles.lineSpacingItem}
            onClick={() => { onChangeSpaceBefore(hasSpaceBefore ? 0 : spaceAmount); setOpen(false); }}
          >
            <span className={styles.lineSpacingCheck} />
            {hasSpaceBefore ? 'Remove space before paragraph' : 'Add space before paragraph'}
          </button>
          <button
            className={styles.lineSpacingItem}
            onClick={() => { onChangeSpaceAfter(hasSpaceAfter ? 0 : spaceAmount); setOpen(false); }}
          >
            <span className={styles.lineSpacingCheck} />
            {hasSpaceAfter ? 'Remove space after paragraph' : 'Add space after paragraph'}
          </button>
        </div>
      )}
    </div>
  );
}

// ── Save status ──────────────────────────────────────────────────────────────

type SaveStatus = 'saved' | 'saving' | 'unsaved' | 'error';

/** A save's answer, and the deck it wrote: newer than what was asked for if a co-editor saved first. */
type WrittenDeck = { saved: FileItem; content: string };

// ── Line SVG preview (insert panel) ──────────────────────────────────────────

// Template dialogs (issue #235) load on first use: the starter decks and the Save As
// dialog are nothing an open deck needs, and this route has a bundle budget.
const NewSlideFromTemplateModal = dynamic(
  () => import('../NewSlideFromTemplateModal').then(m => m.NewSlideFromTemplateModal), { ssr: false });
const SaveTemplateAsDialog = dynamic(
  () => import('@/components/editorChrome/SaveTemplateAsDialog').then(m => m.SaveTemplateAsDialog), { ssr: false });

/**
 * A Slides tool group draws the divider before itself, so the toolbar can leave a group out without
 * leaving a stray rule. Folded into one button (issue #57), the group's panel goes without it.
 */
function withoutLeadingDivider(node: React.ReactNode): React.ReactNode {
  if (!React.isValidElement(node) || node.type !== React.Fragment) return node;
  const children = React.Children.toArray((node.props as { children?: React.ReactNode }).children);
  const [first, ...rest] = children;
  return React.isValidElement(first) && first.type === ToolbarDivider ? rest : children;
}

function LineSvgPreview({ lineType }: { lineType: string }) {
  const color = 'currentColor';
  const sw = 1.5;
  switch (lineType) {
    case 'arrow-left':
      return (
        <svg viewBox="0 0 28 12" width="28" height="12" style={{ flexShrink: 0 }}>
          <line x1="8" y1="6" x2="26" y2="6" stroke={color} strokeWidth={sw} strokeLinecap="round" />
          <polygon points="11 2, 2 6, 11 10" fill={color} />
        </svg>
      );
    case 'arrow':
      return (
        <svg viewBox="0 0 28 12" width="28" height="12" style={{ flexShrink: 0 }}>
          <line x1="2" y1="6" x2="20" y2="6" stroke={color} strokeWidth={sw} strokeLinecap="round" />
          <polygon points="17 2, 26 6, 17 10" fill={color} />
        </svg>
      );
    case 'double-arrow':
      return (
        <svg viewBox="0 0 28 12" width="28" height="12" style={{ flexShrink: 0 }}>
          <line x1="8" y1="6" x2="20" y2="6" stroke={color} strokeWidth={sw} strokeLinecap="round" />
          <polygon points="11 2, 2 6, 11 10" fill={color} />
          <polygon points="17 2, 26 6, 17 10" fill={color} />
        </svg>
      );
    case 'dashed':
      return (
        <svg viewBox="0 0 28 12" width="28" height="12" style={{ flexShrink: 0 }}>
          <line x1="2" y1="6" x2="26" y2="6" stroke={color} strokeWidth={sw} strokeLinecap="round" strokeDasharray="4 3" />
        </svg>
      );
    case 'dashed-arrow':
      return (
        <svg viewBox="0 0 28 12" width="28" height="12" style={{ flexShrink: 0 }}>
          <line x1="2" y1="6" x2="20" y2="6" stroke={color} strokeWidth={sw} strokeLinecap="round" strokeDasharray="4 3" />
          <polygon points="17 2, 26 6, 17 10" fill={color} />
        </svg>
      );
    default: // straight
      return (
        <svg viewBox="0 0 28 12" width="28" height="12" style={{ flexShrink: 0 }}>
          <line x1="2" y1="6" x2="26" y2="6" stroke={color} strokeWidth={sw} strokeLinecap="round" />
        </svg>
      );
  }
}

// ── Lines toolbar dropdown ────────────────────────────────────────────────────

const TOOLBAR_LINE_TYPES = [
  { id: 'straight',     label: 'Line' },
  { id: 'arrow-left',   label: 'Left Arrow' },
  { id: 'arrow',        label: 'Right Arrow' },
  { id: 'double-arrow', label: 'Double Arrow' },
] as const;

function LinesToolbarDropdown({ onAdd }: { onAdd: (lineType: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <ToolbarButton active={open} onClick={() => setOpen((v) => !v)} title="Insert line">
        <Minus size={14} />
        <ChevronDown size={10} style={{ marginLeft: 1 }} />
      </ToolbarButton>
      {open && (
        <div className={styles.lineSpacingDropdown}>
          {TOOLBAR_LINE_TYPES.map((lt) => (
            <button
              key={lt.id}
              className={styles.lineSpacingItem}
              onClick={() => { onAdd(lt.id); setOpen(false); }}
            >
              <LineSvgPreview lineType={lt.id} />
              <span style={{ marginLeft: '0.5em' }}>{lt.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Main component ───────────────────────────────────────────────────────────

/** Slides' side panels: today's right-hand tabs, plus the master, in a right rail. */
const SLIDE_SIDES: RailSide[] = ['right'];
const SLIDE_PANEL_SPEC: RailSpec = {
  sides: SLIDE_SIDES,
  panels: [
    { id: 'layout', side: 'right' },
    { id: 'theme', side: 'right' },
    { id: 'insert', side: 'right' },
    { id: 'master', side: 'right' },
  ],
};
const SLIDE_PANELS_OPEN: Partial<Record<RailSide, string>> = { right: 'layout' };

/**
 * What slide one looks like, as far as Drive's preview is concerned: the slide
 * itself, plus the theme and master it inherits its look from. Equal whenever
 * the first slide would draw the same, so editing slide nine redraws nothing.
 */
function firstSlideSignature(presentation: SlidePresentation): string {
  return JSON.stringify([presentation.slides[0] ?? null, presentation.theme, presentation.master ?? null]);
}

export function SlideEditor() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const exitEditor = useEditorExit();
  const queryClient = useQueryClient();
  const { fontFamilyNames: FONT_FAMILIES } = useAvailableFonts();
  const slideId = searchParams.get('id') ?? '';
  useAccessRevocation(slideId);
  const { spellCheck } = useSpellCheck();
  const currentUser = useUser();
  const [authToken, setAuthToken] = useState<string | null>(null);
  useEffect(() => {
    setAuthToken(localStorage.getItem('access_token'));
  }, []);

  const { dekRef, dekResolved } =
    useEncryptedDocumentContent({ id: slideId, filename: 'slide.json' });
  const toast = useToast();
  // Rejects a save that would overwrite a revision written elsewhere since this
  // presentation was loaded. See `useContentVersionGuard`.
  const versionGuard = useContentVersionGuard();
  const writeChainRef = useRef<Promise<unknown>>(Promise.resolve());

  const [title, setTitle] = useState('');
  const [presentation, setPresentation] = useState<SlidePresentation>(makeDefaultPresentation);
  const [selectedSlideIdx, setSelectedSlideIdx] = useState(0);
  const [selectedElementId, setSelectedElementId] = useState<string | null>(null);
  const [editingElementId, setEditingElementId] = useState<string | null>(null);
  const [editingInitialText, setEditingInitialText] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('saved');
  const [presenterMode, setPresenterMode] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [showNewFromTemplate, setShowNewFromTemplate] = useState(false);
  const [showTemplateExport, setShowTemplateExport] = useState(false);
  const exportingPdfRef = useRef(false);
  const [masterMode, setMasterMode] = useState(false);
  // Layout, theme, insert and the slide master are tabs in a right rail (lib/panelLayouts.ts).
  const panels = useRailState('slides-editor', SLIDE_PANEL_SPEC, SLIDE_PANELS_OPEN);
  const openSidePanel = (['layout', 'theme', 'insert'] as const).find((id) => panels.isOpen(id)) ?? null;
  // The master's tab opens with master mode, and its old place — instead of the other tabs —
  // goes back to Layout when master mode ends.
  useEffect(() => {
    if (masterMode) panels.open('master');
    else if (panels.isOpen('master')) panels.open('layout');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [masterMode]);
  const [zoom, setZoom] = useState(100);

  const [showShareDialog, setShowShareDialog] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const [videoDialogOpen, setVideoDialogOpen] = useState(false);
  const [videoUrlInput, setVideoUrlInput] = useState('');
  const [sheetDialogOpen, setSheetDialogOpen] = useState(false);
  const [imageDialogOpen, setImageDialogOpen] = useState(false);
  const [diagramDialogOpen, setDiagramDialogOpen] = useState(false);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const titleSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSavedRef = useRef('');
  // True once the user has changed the deck through `updatePresentation`. The
  // flush on leave is gated on it, because "what is on screen differs from what
  // was loaded" is also true of a deck whose content query has not come back
  // yet — flushing *that* would write the empty default over a real
  // presentation. Remote presence updates go through `setPresentation`
  // directly, so they never set it.
  const hasEditedRef = useRef(false);
  // The deck handed to the most recent flush write. `pagehide` and the unmount
  // cleanup both fire on a tab close, and this is what stops the pair writing
  // the same content twice — the second write would carry the revision the
  // first one superseded and be rejected as stale.
  const lastFlushedRef = useRef('');
  const exportRef = useRef<HTMLDivElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const dragSrcIdx = useRef<number | null>(null);
  const initialSaveDoneRef = useRef(false);
  // Forward-ref to the content autosave — set once `contentMutation` is defined
  // below, and read from the OOXML load effect, which runs before that
  // definition point. That effect needs it for one case: a deck created here
  // and never saved, whose empty record has to become a real package.
  const contentMutationRef = useRef<(content: string) => void>(() => {});
  // Office mode (issue #43) — declared here (before useSlidePresence, which
  // needs it to skip presence for office-mode files) since `officeMode`
  // itself isn't known until the getSlide query settles, later in this
  // component. Synced by an effect below.
  const officeModeRef = useRef(false);

  /**
   * The stored deck has been read and applied, so the presentation on screen is
   * this file's rather than the default one every mount starts with.
   */
  const contentAppliedRef = useRef(false);

  const onRemotePresentationRef = useRef<((p: unknown) => void) | null>(null);
  onRemotePresentationRef.current = (incoming: unknown) => {
    try {
      const parsed = incoming as SlidePresentation;
      if (!parsed?.slides?.length) return;
      // Not before this file has been read. Presence is keyed on the Drive file
      // id and connects on mount, while the deck is fetched, decrypted and
      // parsed asynchronously — so a peer's update, or the room's own state,
      // routinely arrives while the editor is still showing
      // `makeDefaultPresentation()`. Applying it then replaces the load that is
      // about to land, and the next autosave writes that back over the file.
      // Presence was skipped for `.pptx` entirely until this editor started
      // creating them, which is why the ordering never had to be stated.
      if (!contentAppliedRef.current) return;
      setPresentation(parsed);
    } catch {
      // ignore malformed remote presentation updates
    }
  };

  const { remoteUsers, broadcastPresentation } = useSlidePresence({
    slideId,
    userName: currentUser?.name ?? 'Anonymous',
    authToken,
    // Presence is keyed on the Drive file id and carries the editor's own
    // presentation model, so it does not care which format the file is stored
    // in. It used to be skipped for `.pptx` files back when those were only
    // ever uploads (issue #43); leaving it that way now would mean no deck
    // created from this point on could be co-edited.
    enabled: !!slideId,
    selectedSlideIndex: selectedSlideIdx,
    onRemotePresentationRef,
    versionGuard,
  });

  // A presentation is a `.pptx`, so the Drive file's own metadata identifies
  // it. This used to ask `slidesApi.getSlide` first and read its 404 as "not
  // bespoke JSON, therefore OOXML"; no deck was ever stored in that format and
  // it is gone, so there is one query and no probe.
  const {
    data: officeFileMeta,
    isLoading: officeFallbackLoading,
    isError: officeFallbackIsError,
    isFetchedAfterMount: officeFileMetaIsFresh,
  } = useQuery({
    queryKey: ['slide-file', slideId],
    queryFn: () => storageApi.getFileMetadata(slideId),
    enabled: !!slideId,
    staleTime: 0,
    retry: false,
  });

  const officeApp = officeFileMeta ? officeAppForFile(officeFileMeta.mimeType, officeFileMeta.name) : null;
  const officeMode = officeApp === 'slides';
  const slideNotFound = officeFallbackIsError || (!!officeFileMeta && officeApp !== 'slides');
  // A PowerPoint template (`.potx`, issue #235) is edited as itself: every save
  // keeps its name and its main part's content type, which PowerPoint checks
  // against the extension.
  const isTemplate = !!officeFileMeta && isTemplateFile(officeFileMeta.mimeType ?? '', officeFileMeta.name);

  useEffect(() => { officeModeRef.current = officeMode; }, [officeMode]);
  const officeFileMetaRef = useRef<FileItem | null>(null);
  useEffect(() => { officeFileMetaRef.current = officeFileMeta ?? null; }, [officeFileMeta]);
  const presentationRef = useRef<SlidePresentation>(presentation);
  presentationRef.current = presentation;

  // Drive's picture of this deck is its first slide, drawn from the slide
  // rail's own thumbnail — the one place slide one is always on screen.
  const slideRailRef = useRef<HTMLDivElement | null>(null);
  const preview = useDocumentPreview(slideId, {
    render: async () => {
      const thumb = slideRailRef.current?.querySelector<HTMLElement>(
        `[data-slide-index="0"] .${styles.thumbnailPreview}`,
      );
      return thumb ? renderElementPreview(thumb) : null;
    },
  });

  const { data: dbThemesData } = useQuery({
    queryKey: ['slide-themes'],
    queryFn: () => slidesApi.listThemes(),
    staleTime: 60_000,
  });

  const [themeDialogState, setThemeDialogState] = useState<{ mode: ThemeEditorMode; theme: SlideTheme | null } | null>(null);

  const createThemeMutation = useMutation({
    mutationFn: (body: CreateThemeRequest) => slidesApi.createTheme(body),
    onSuccess: (created) => {
      queryClient.invalidateQueries({ queryKey: ['slide-themes'] });
      applyTheme(dbThemeToTheme(created));
      setThemeDialogState(null);
      toast.success('Theme created');
    },
    onError: () => toast.error('Failed to create theme'),
  });

  const updateThemeMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateThemeRequest }) => slidesApi.updateTheme(id, body),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['slide-themes'] });
      setThemeDialogState(null);
      toast.success('Theme updated');
    },
    onError: () => toast.error('Failed to update theme'),
  });

  const deleteThemeMutation = useMutation({
    mutationFn: (id: string) => slidesApi.deleteTheme(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['slide-themes'] });
      setThemeDialogState(null);
      toast.success('Theme deleted');
    },
    onError: () => toast.error('Failed to delete theme'),
  });

  const isLoading = officeFallbackLoading;

  // ── Title + content load (issue #43) ────────────────────────────────────
  useEffect(() => {
    if (officeMode && officeFileMeta) setTitle(stripOoxmlExtension(officeFileMeta.name));
  }, [officeMode, officeFileMeta]);

  const officeContentLoadStartedRef = useRef(false);
  useEffect(() => {
    // `currentUser?.id` as well as `dekResolved`, because the two can disagree.
    // `useEncryptedDocumentContent` reports "resolved" straight away when it
    // has no user yet — there is nothing to resolve a key *for* — and auth
    // arriving a moment later starts the real resolution. Reading on that first
    // signal takes the one-shot guard below with it, so the file is read with
    // no key and the resolution that follows never gets to re-read: an
    // encrypted deck opens as the default one, and the next autosave writes
    // that over it. The probe this path replaced took long enough to settle
    // that the window never opened.
    if (!currentUser?.id) return;
    if (!officeMode || !officeFileMeta || !dekResolved || officeContentLoadStartedRef.current) return;
    // Details cached from the last visit name the version the deck had then.
    if (!officeFileMetaIsFresh) return;
    officeContentLoadStartedRef.current = true;
    // Only here, where the deck is read. The details are fetched again whenever the window gets
    // focus, and taking their version then would let the next save overwrite a deck nobody read.
    versionGuard.observe(officeFileMeta.contentVersion);
    let cancelled = false;
    (async () => {
      try {
        // `driveReadBytes`, not `downloadFile`: the record this deck was just
        // created as has no body, which the download endpoint answers with 409
        // `NO_CONTENT` rather than with the zero bytes the empty branch below
        // is written for.
        const stored = await measurePhase('slide:fetch', () => driveReadBytes(slideId));
        if (cancelled) return;
        // The effect is gated on `dekResolved`, which is set when the
        // resolution finishes — so the ref holds this file's key by now, or
        // there is genuinely none. (`awaitDek()` is not a stronger guarantee
        // here: it awaits the in-flight resolution, and when none has *started*
        // it returns the same empty ref immediately.)
        const dek = dekRef.current;
        // Ciphertext, and no key to open it with — yet. After a full page load
        // the keyring is restored from this device's store asynchronously, and
        // until it is, `useEncryptedDocumentContent` reports "resolved" with no
        // key; it flips back and resolves for real a moment later. Reading on
        // that first signal parsed ciphertext as a deck, failed, and — the load
        // being one-shot — never read again, so a reopened presentation showed
        // the default deck and the first edit wrote that over the real one.
        // Re-arming here lets the resolution that follows read it properly.
        if (stored.byteLength > 0 && !dek && !looksLikeOoxml(stored)) {
          officeContentLoadStartedRef.current = false;
          return;
        }
        // Whether the stored bytes are ciphertext is read off the bytes, the
        // same way `readStoredWorkbook` does it for sheets. Asking
        // `isNewEncryption` reads the *session* rather than the file, and is
        // wrong at both ends: a deck created and then reopened before the
        // sealing save landed has a key and a plaintext body, and a load racing
        // the mint has the flag unset for a body that is already ciphertext.
        // A package is a zip, and ciphertext opening with the zip magic is a
        // 1-in-2^32 accident.
        const plain = stored.byteLength > 0 && dek && !looksLikeOoxml(stored)
          ? await measurePhase('slide:decrypt', async () => decryptFile(stored, dek))
          : stored;
        // A presentation created here starts with no body at all: a `.pptx` is
        // a zip, so the server writes no seed. The default deck already on
        // screen is what it should look like, and this save is what turns the
        // empty record into a real package — now rather than on the first edit,
        // or a deck opened and closed again stays a zero-byte file.
        if (plain.byteLength === 0) {
          // The default deck on screen *is* this file's content, and the save
          // below is what makes it so — co-editing may start from here.
          contentAppliedRef.current = true;
          contentMutationRef.current(JSON.stringify(presentationRef.current));
          return;
        }

        // The model packed into the deck is the lossless copy; the deck itself
        // is what PowerPoint reads and what a file from anywhere else arrives
        // as. Preferring the model is what keeps themes, transitions, gradient
        // backgrounds and speaker-note formatting across a save — pptxgenjs
        // carries none of them (issue #127).
        const model = await readNeutrinoModel(plain, 'slides');
        if (cancelled) return;
        if (model) {
          const parsed = JSON.parse(model) as SlidePresentation;
          setPresentation(parsed);
          lastSavedRef.current = model;
          contentAppliedRef.current = true;
          preview.loaded(firstSlideSignature(parsed), !!officeFileMeta.coverThumbnailUrl);
          return;
        }

        const file = new File(
          [plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength) as ArrayBuffer],
          officeFileMeta.name,
          { type: officeFileMeta.mimeType },
        );
        const { importFromPptx } = await import('./pptxImport');
        if (cancelled) return;
        // Unzipping the package and walking every `slide<n>.xml` — the phase
        // that scales with deck size, and the one `E1` is about.
        const imported = await measurePhase('slide:import', () => importFromPptx(file));
        if (cancelled) return;
        setPresentation(imported);
        lastSavedRef.current = JSON.stringify(imported);
        contentAppliedRef.current = true;
        preview.loaded(firstSlideSignature(imported), !!officeFileMeta.coverThumbnailUrl);
      } catch {
        if (!cancelled) toast.error('Failed to open this file for editing');
      }
    })();
    return () => {
      cancelled = true;
      // A load cancelled before it applied anything has to be allowed to run
      // again. The key hook re-resolves after a full page load (the keyring is
      // restored a moment after mount), and that flip of `dekResolved` lands
      // here mid-read: the read quits at its next `cancelled` check, and with
      // the one-shot flag still set nothing ever read the deck — it opened as
      // the default presentation, plaintext and encrypted files alike.
      if (!contentAppliedRef.current) officeContentLoadStartedRef.current = false;
    };
  // toast is intentionally omitted — a fresh identity on every render would
  // otherwise cancel this one-shot load via the cleanup function above.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [officeMode, officeFileMeta, officeFileMetaIsFresh, slideId, dekResolved, currentUser?.id]);

  /**
   * Write `content` to Drive — the one place a presentation is persisted.
   *
   * Split out of the mutation below because the flush-on-leave path (issue #12)
   * has to reach it directly: a React Query mutation is driven by an observer
   * this component owns, and the flush's last call happens while that component
   * is being torn down.
   *
   * `keepalive` lets the request outlive the document, for the save fired as the
   * user navigates away — see `AutosaveTransport` in `@neutrino/api-drive`.
   */
  /**
   * The package a deck is stored as: the PowerPoint deck other tools read, plus
   * this editor's own model (see `writeContentNow`), declared as a document or
   * as a template.
   */
  async function buildDeckPackage(pres: SlidePresentation, content: string, kind: PackageKind): Promise<Uint8Array> {
    const deck = await exportAsPptxBytes(pres);
    const bytes = await packNeutrinoModel(deck, 'slides', content);
    return kind === 'template' ? setPackageKind(bytes, 'slides', 'template') : bytes;
  }

  async function writeContent(content: string, keepalive = false): Promise<WrittenDeck> {
    // One write at a time. Two saves in flight both carried the version the deck had before
    // either, so the second was refused as a conflict (409) — and Back, which waits for its save,
    // then stayed on the page. Each write now starts after the last, with the version it left.
    const run = () => writeContentNow(content, keepalive);
    const next = writeChainRef.current.then(run, run);
    writeChainRef.current = next.catch(() => {});
    return next;
  }

  async function writeContentNow(asked: string, keepalive: boolean): Promise<WrittenDeck> {
    const transport = keepalive ? { keepalive: true } : undefined;
    // Re-serialize the current presentation into real PPTX bytes and write
    // them to the SAME Drive file id via the binary-safe transport.
    {
      const meta = officeFileMetaRef.current;
      if (!meta) throw new Error('office-meta-missing');
      // The backstop for every caller above (issue #265): the deck on screen
      // is not this file's until the load has applied it.
      if (!contentAppliedRef.current) throw new Error('content-not-loaded');
      if (!dekRef.current) throw new Error('no-dek');
      // The package carries both halves: the PowerPoint deck other tools
      // read, and this editor's own presentation model, which is what keeps
      // themes, transitions and gradient backgrounds — none of which survive
      // pptxgenjs — across a save. See `lib/ooxmlContainer.ts`.
      // Those bytes are encrypted like everything else. They used not to be,
      // on the grounds that "downloading the raw file must open in real
      // PowerPoint" (issue #43, criterion 3) — but Drive's download decrypts
      // client-side, so the .pptx that reaches the user's disk is the same
      // either way. What the plaintext write bought was a readable deck in
      // object storage: issue #95.
      const dek = dekRef.current;
      let content: string | null = null;
      const saved = await versionGuard.write(async (check) => {
        // Again only when a co-editor saved first, whose changes are on screen by now.
        content = content === null ? asked : JSON.stringify(presentationRef.current);
        const bytes = await buildDeckPackage(
          presentationRef.current, content,
          isTemplateFile(meta.mimeType ?? '', meta.name) ? 'template' : 'document',
        );
        return driveAutosaveEncryptedBytes(slideId, bytes, meta.name, dek, check, transport);
      });
      return { saved, content: content ?? asked };
    }
  }

  const contentMutation = useMutation({
    mutationFn: ({ content }: { content: string }) => writeContent(content),
    onMutate: () => setSaveStatus('saving'),
    onSuccess: ({ saved, content }) => {
      setSaveStatus('saved');
      lastSavedRef.current = content;
      preview.saved(firstSlideSignature(presentationRef.current), !!saved?.coverThumbnailUrl);
      queryClient.invalidateQueries({ queryKey: ['slides'] });
      indexOnSave(currentUser?.id, {
        id: slideId,
        type: 'slide',
        title,
        content: extractSlideText(content),
      });
    },
    onError: (err) => {
      setSaveStatus('error');
      if (err instanceof Error && err.message === 'no-dek') {
        toast.warning(ENCRYPTION_WARNING_MESSAGE);
        return;
      }
      versionGuard.handleError(err);
    },
  });

  /** Rename the presentation. Split out for the same reason as `writeContent`. */
  async function writeTitle(t: string): Promise<void> {
    // There is no `slides` row to PATCH — rename through the generic Drive
    // rename call (the same one FileContextMenu's rename action uses). The
    // extension goes back on: the title is what the user typed, and the file
    // still has to land on disk as a deck PowerPoint opens.
    const meta = officeFileMetaRef.current;
    const template = !!meta && isTemplateFile(meta.mimeType ?? '', meta.name);
    await filesystemApi.updateFile(slideId, { name: withOoxmlExtension(t, 'slides', { template }) });
  }

  const titleMutation = useMutation({
    mutationFn: ({ title: t }: { title: string }) => writeTitle(t),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['slides'] }),
  });

  useEffect(() => {
    contentMutationRef.current = (content: string) => { contentMutation.mutate({ content }); };
  }, [contentMutation]);

  const scheduleAutoSave = useCallback((pres: SlidePresentation) => {
    // Nothing is saved before the stored deck is in (issue #265): until then
    // the deck on screen is `makeDefaultPresentation()`, and writing it — or an
    // edit of it — would replace the file. The load does not save what it
    // applies, so a write that landed first would never be put right.
    if (!contentAppliedRef.current) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    hasEditedRef.current = true;
    setSaveStatus('unsaved');
    saveTimerRef.current = setTimeout(() => {
      const content = JSON.stringify(pres);
      contentMutation.mutate({ content });
    }, 2000);
  }, [contentMutation]);

  function updatePresentation(updater: (p: SlidePresentation) => SlidePresentation) {
    // Every edit comes through here, so this is the deck's read-only gate while
    // it loads (issue #265): an edit of the default deck would be replaced by
    // the load a moment later anyway, and must never be saved over the file.
    if (!contentAppliedRef.current) return;
    setPresentation((prev) => {
      const next = updater(prev);
      scheduleAutoSave(next);
      broadcastPresentation(next);
      return next;
    });
  }

  async function handleBack() {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const content = JSON.stringify(presentation);
    // Before the load, "differs from what was saved" is true of the default
    // deck too — and saving it would replace the file (issue #265).
    if (contentAppliedRef.current && content !== lastSavedRef.current) {
      await contentMutation.mutateAsync({ content });
    }
    queryClient.invalidateQueries({ queryKey: ['slides'] });
    exitEditor();
  }

  /** Menu / Ctrl+S: skip the autosave debounce and write the deck now. */
  const handleManualSave = useCallback(() => {
    // Ctrl+S during the load would save the default deck over the file (issue #265).
    if (!contentAppliedRef.current) return;
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    contentMutation.mutate({ content: JSON.stringify(presentationRef.current) });
  }, [contentMutation]);

  const handleNewPresentation = useCallback(async () => {
    const created = await slidesApi.createSlide({ title: 'Untitled presentation' });
    router.push(`/slides/editor?id=${created.id}`);
  }, [router]);

  const handleDuplicate = useCallback(async () => {
    // The copy is a new Drive file with no key of its own, so mint a DEK and
    // register it the way an editor's first save does. This used to fall back
    // to a plaintext write when there was no key pair on this device, which
    // left a presentation that could never be encrypted (issue #95). Checked
    // before the copy is created so a locked vault leaves no empty deck behind.
    if (!(await canEncryptFor(currentUser?.id))) {
      toast.warning(ENCRYPTION_WARNING_MESSAGE);
      return;
    }
    const content = JSON.stringify(presentationRef.current);
    const copyTitle = `${title || 'Untitled presentation'} (copy)`;
    const copy = await slidesApi.createSlide({ title: copyTitle });
    const dek = await mintFileKey(currentUser?.id, copy.id);
    // The same package `writeContent` builds: the PowerPoint deck other tools
    // read, plus this editor's own model, which is what carries the themes and
    // transitions pptxgenjs cannot.
    const deck = await exportAsPptxBytes(presentationRef.current);
    const bytes = await packNeutrinoModel(deck, 'slides', content);
    await driveAutosaveEncryptedBytes(
      copy.id, bytes, withOoxmlExtension(copyTitle, 'slides'), dek,
    );
    queryClient.invalidateQueries({ queryKey: ['slides'] });
    router.push(`/slides/editor?id=${copy.id}`);
  }, [title, currentUser?.id, queryClient, router, toast]);

  // Unlike the .pptx export, this one decrypts and rasterises every picture on
  // every slide, so it can take a moment on a deck full of images — hence the
  // busy flag, which also stops a second run piling up behind the first.
  const handleExportPdf = useCallback(async () => {
    if (exportingPdfRef.current) return;
    exportingPdfRef.current = true;
    setExportingPdf(true);
    try {
      await exportAsPdf(title || 'presentation', presentationRef.current);
    } catch (err) {
      console.error('[slides:pdf] export failed', err);
      toast.error('Could not export this presentation as a PDF.');
    } finally {
      exportingPdfRef.current = false;
      setExportingPdf(false);
    }
  }, [title, toast]);

  function handleTitleChange(e: React.ChangeEvent<HTMLInputElement>) {
    const val = e.target.value;
    setTitle(val);
    if (titleSaveTimerRef.current) clearTimeout(titleSaveTimerRef.current);
    titleSaveTimerRef.current = setTimeout(() => {
      const trimmed = val.trim();
      if (!trimmed) return;
      titleMutation.mutate({ title: trimmed });
      const content = JSON.stringify(presentation);
      contentMutation.mutate({ content });
    }, 2000);
  }

  function handleTitleBlur() {
    const trimmed = title.trim();
    if (!trimmed) return;
    if (titleSaveTimerRef.current) {
      clearTimeout(titleSaveTimerRef.current);
      titleSaveTimerRef.current = null;
    }
    titleMutation.mutate({ title: trimmed });
    const content = JSON.stringify(presentation);
    contentMutation.mutate({ content });
  }

  // Close dropdowns on outside click
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (exportRef.current && !exportRef.current.contains(e.target as Node)) setExportOpen(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  // ── Flush pending edits on the way out (issue #12) ─────────────────────────
  //
  // Autosave is debounced by 2s and `handleBack` was the only path that cancelled
  // the timer and wrote before navigating — so every other way out of the editor
  // (the browser's back button, a closed or reloaded tab, a typed URL, any
  // `router.push` that is not the back button) dropped the last two seconds of
  // work, because the unmount cleanup only cleared the timer.
  //
  // Reassigned every render rather than captured in the effect below, so the
  // flush always sees the current handlers and title without the effect having
  // to re-subscribe — a re-subscribe would run its own cleanup, and the cleanup
  // is one of the things that flushes.
  const flushPendingSavesRef = useRef<() => void>(() => {});
  // Cleared before the teardown flush, so the write it fires does not report
  // its progress into a component that is already gone.
  const mountedRef = useRef(true);
  flushPendingSavesRef.current = () => {
    const setStatus = (s: SaveStatus) => { if (mountedRef.current) setSaveStatus(s); };
    if (titleSaveTimerRef.current) {
      clearTimeout(titleSaveTimerRef.current);
      titleSaveTimerRef.current = null;
      const trimmed = title.trim();
      // `writeTitle`/`writeContent` directly, not the mutations: a mutation is
      // driven by an observer this component owns, and by the time the unmount
      // cleanup runs that observer is gone.
      if (trimmed) {
        writeTitle(trimmed)
          .then(() => queryClient.invalidateQueries({ queryKey: ['slides'] }))
          .catch(() => {});
      }
    }
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!hasEditedRef.current || !contentAppliedRef.current) return;
    const content = JSON.stringify(presentationRef.current);
    if (content === lastSavedRef.current || content === lastFlushedRef.current) return;
    lastFlushedRef.current = content;
    setStatus('saving');
    writeContent(content, true)
      .then(({ content: written }) => {
        lastSavedRef.current = written;
        setStatus('saved');
        queryClient.invalidateQueries({ queryKey: ['slides'] });
        indexOnSave(currentUser?.id, {
          id: slideId,
          type: 'slide',
          title,
          content: extractSlideText(written),
        });
      })
      .catch((err) => {
        versionGuard.handleError(err);
        // Let the next flush try again. Only the tab-hidden path has a next
        // one, but that is exactly the path where the editor lives on and the
        // user has no idea the write failed.
        lastFlushedRef.current = '';
        setStatus('error');
      });
  };

  /** Whether anything on screen has yet to reach the server. */
  const hasUnsavedWorkRef = useRef<() => boolean>(() => false);
  hasUnsavedWorkRef.current = () =>
    titleSaveTimerRef.current !== null
    || (hasEditedRef.current && JSON.stringify(presentationRef.current) !== lastSavedRef.current);

  useEffect(() => {
    const flush = () => flushPendingSavesRef.current();
    const onVisibilityChange = () => { if (document.visibilityState === 'hidden') flush(); };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const dirty = hasUnsavedWorkRef.current();
      flush();
      // The flush is best-effort on this path. It asks for `keepalive`, which
      // the browser only honours up to a 64 KB body (`KEEPALIVE_MAX_BYTES` in
      // api-drive) — a deck with images, or any `.pptx`, which is a zip, goes
      // over that and degrades to an ordinary request racing the unload. Worse,
      // the OOXML branch has to build the package first, and that is async. So
      // the user gets the browser's own "leave site?" prompt and, with it, the
      // chance to stay while the save lands.
      if (dirty) e.preventDefault();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', onBeforeUnload);
      mountedRef.current = false;
      // Every in-app navigation ends here — the page lives on, so this write
      // has the whole session to complete.
      flush();
    };
  }, []);

  const elementKeysLive = !!selectedElementId && !editingElementId;
  useCommand('slides.element.delete', () => { if (selectedElementId) deleteElement(selectedElementId); }, { enabled: elementKeysLive });

  // Typing onto a selected text box starts editing it with that character.
  useKeyHandler((e) => {
    if (!selectedElementId) return;
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const slide = presentation.slides[selectedSlideIdx] ?? presentation.slides[0];
    const selectedEl = slide?.elements.find((el) => el.id === selectedElementId);
    if (selectedEl?.type === 'text' && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setEditingInitialText(e.key);
      setEditingElementId(selectedElementId);
    }
  }, { enabled: elementKeysLive });

  // ── Slide operations ─────────────────────────────────────────────────────

  const currentSlide = presentation.slides[selectedSlideIdx] ?? presentation.slides[0];

  function applyTheme(theme: Theme) {
    updatePresentation((p) => ({
      ...p,
      theme,
      slides: p.slides.map((s) => ({
        ...s,
        background: theme.backgroundImage
          ? { type: 'image', value: theme.backgroundImage, objectFit: 'cover' as const }
          : { type: 'color', value: theme.gradient ?? theme.backgroundColor },
        transition: theme.defaultTransition,
        elements: s.elements.map((el) => {
          if (el.type === 'text') return { ...el, style: { ...el.style, color: theme.textColor, fontFamily: theme.fontFamily } };
          if (el.type === 'shape') return { ...el, fill: theme.primaryColor };
          return el;
        }),
      })),
    }));
  }

  function applyLayout(layout: (typeof SLIDE_LAYOUTS)[number]) {
    const master = presentation.master ?? makeDefaultMaster();
    const elements = layout.makeElements(presentation.theme, master);
    updateCurrentSlide((s) => ({ ...s, elements }));
    setSelectedElementId(null);
    panels.open('layout');
  }

  function addSlide() {
    const theme = presentation.theme;
    const newSlide: Slide = {
      id: uid(),
      background: theme.backgroundImage
        ? { type: 'image', value: theme.backgroundImage, objectFit: 'cover' as const }
        : { type: 'color', value: theme.gradient ?? theme.backgroundColor },
      elements: [],
      notes: '',
      transition: theme.defaultTransition,
    };
    updatePresentation((p) => {
      const slides = [...p.slides];
      slides.splice(selectedSlideIdx + 1, 0, newSlide);
      return { ...p, slides };
    });
    setSelectedSlideIdx(selectedSlideIdx + 1);
    setSelectedElementId(null);
  }

  function duplicateSlide() {
    const copy: Slide = {
      ...currentSlide,
      id: uid(),
      elements: currentSlide.elements.map((el) => ({ ...el, id: uid() })),
    };
    updatePresentation((p) => {
      const slides = [...p.slides];
      slides.splice(selectedSlideIdx + 1, 0, copy);
      return { ...p, slides };
    });
    setSelectedSlideIdx(selectedSlideIdx + 1);
  }

  function deleteSlide() {
    if (presentation.slides.length <= 1) return;
    updatePresentation((p) => {
      const slides = p.slides.filter((_, i) => i !== selectedSlideIdx);
      return { ...p, slides };
    });
    setSelectedSlideIdx(Math.max(0, selectedSlideIdx - 1));
    setSelectedElementId(null);
  }

  function moveSlide(dir: -1 | 1) {
    const newIdx = selectedSlideIdx + dir;
    if (newIdx < 0 || newIdx >= presentation.slides.length) return;
    updatePresentation((p) => {
      const slides = [...p.slides];
      [slides[selectedSlideIdx], slides[newIdx]] = [slides[newIdx], slides[selectedSlideIdx]];
      return { ...p, slides };
    });
    setSelectedSlideIdx(newIdx);
  }

  // ── Drag-to-reorder ──────────────────────────────────────────────────────

  function handleSlideDragStart(e: React.DragEvent, idx: number) {
    dragSrcIdx.current = idx;
    e.dataTransfer.effectAllowed = 'move';
  }

  function handleSlideDragOver(e: React.DragEvent, idx: number) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragOverIdx(idx);
  }

  function handleSlideDrop(e: React.DragEvent, dropIdx: number) {
    e.preventDefault();
    const srcIdx = dragSrcIdx.current;
    if (srcIdx === null || srcIdx === dropIdx) {
      setDragOverIdx(null);
      return;
    }
    updatePresentation((p) => {
      const slides = [...p.slides];
      const [removed] = slides.splice(srcIdx, 1);
      slides.splice(dropIdx, 0, removed);
      return { ...p, slides };
    });
    setSelectedSlideIdx(dropIdx);
    setSelectedElementId(null);
    dragSrcIdx.current = null;
    setDragOverIdx(null);
  }

  function handleSlideDragEnd() {
    dragSrcIdx.current = null;
    setDragOverIdx(null);
  }

  function updateCurrentSlide(updater: (s: Slide) => Slide) {
    updatePresentation((p) => {
      const slides = p.slides.map((s, i) => i === selectedSlideIdx ? updater(s) : s);
      return { ...p, slides };
    });
  }

  // ── Element operations ───────────────────────────────────────────────────

  function addTextBox() {
    const el: TextElement = {
      id: uid(),
      type: 'text',
      x: 20, y: 40, w: 60, h: 15,
      content: 'New text box',
      style: { fontSize: 24, bold: false, italic: false, underline: false, color: presentation.theme.textColor, align: 'left', fontFamily: 'Inter' },
    };
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
  }

  function addShape(shape: string) {
    const el: ShapeElement = {
      id: uid(),
      type: 'shape',
      shape,
      x: 30, y: 35, w: 40, h: 25,
      fill: presentation.theme.primaryColor,
      stroke: '#000000',
      strokeWidth: 1,
      strokeDash: '',
    };
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
  }

  function addLine(lineType: string) {
    const def = LINE_CATALOG[lineType];
    if (!def) return;
    const el: LineElement = {
      id: uid(), type: 'line',
      x1: 20, y1: 50, x2: 80, y2: 50,
      stroke: '#1f2937', strokeWidth: 2,
      ...(def.strokeDash   ? { strokeDash:  def.strokeDash  } : {}),
      ...(def.startArrow   ? { startArrow:  def.startArrow  } : {}),
      ...(def.endArrow     ? { endArrow:    def.endArrow    } : {}),
    };
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
  }

  function handleInsertDrop(kind: string, shape: string | null, pctX: number, pctY: number) {
    if (kind === 'text') {
      const w = 60, h = 15;
      const el: TextElement = {
        id: uid(),
        type: 'text',
        x: Math.max(0, Math.min(100 - w, pctX - w / 2)),
        y: Math.max(0, Math.min(100 - h, pctY - h / 2)),
        w, h,
        content: 'New text box',
        style: { fontSize: 24, bold: false, italic: false, underline: false, color: presentation.theme.textColor, align: 'left', fontFamily: 'Inter' },
      };
      updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
      setSelectedElementId(el.id);
    } else if (kind === 'shape' && shape) {
      const w = 40, h = 25;
      const el: ShapeElement = {
        id: uid(),
        type: 'shape',
        shape,
        x: Math.max(0, Math.min(100 - w, pctX - w / 2)),
        y: Math.max(0, Math.min(100 - h, pctY - h / 2)),
        w, h,
        fill: presentation.theme.primaryColor,
        stroke: '#000000',
        strokeWidth: 1,
        strokeDash: '',
      };
      updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
      setSelectedElementId(el.id);
    } else if (kind === 'line' && shape) {
      const def = LINE_CATALOG[shape];
      if (!def) return;
      const halfLen = 15;
      const el: LineElement = {
        id: uid(), type: 'line',
        x1: Math.max(0, pctX - halfLen), y1: pctY,
        x2: Math.min(100, pctX + halfLen), y2: pctY,
        stroke: '#1f2937', strokeWidth: 2,
        ...(def.strokeDash ? { strokeDash: def.strokeDash } : {}),
        ...(def.startArrow ? { startArrow: def.startArrow } : {}),
        ...(def.endArrow   ? { endArrow:   def.endArrow   } : {}),
      };
      updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
      setSelectedElementId(el.id);
    }
  }

  // ── Video embed operations ────────────────────────────────────────────────

  function addVideo(url: string) {
    const { isPortrait } = getVideoEmbedInfo(url);
    // On a 16:9 slide: landscape (16:9) → h% = w%; portrait (9:16) → h% = w% × 256/81.
    // Shorts default: w=25 → h≈79, centered horizontally.
    const defaults = isPortrait
      ? { x: 37.5, y: 10, w: 25, h: Math.round(25 * 256 / 81) }
      : { x: 10, y: 10, w: 80, h: 80 };
    const el: VideoElement = {
      id: uid(),
      type: 'video',
      ...defaults,
      url,
      autoplay: false,
      loop: false,
      muted: false,
    };
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
  }

  // ── Image operations ──────────────────────────────────────────────────────

  function addImage(src: string, driveFileId?: string, box?: { x: number; y: number; w: number; h: number }) {
    const el: ImageElement = {
      id: uid(),
      type: 'image',
      x: 10, y: 10, w: 80, h: 70,
      ...box,
      src,
      driveFileId,
      opacity: 1,
      tintStrength: 0,
      brightness: 0,
      contrast: 0,
      saturation: 0,
      warmth: 0,
      objectFit: 'cover',
    };
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
  }

  // ── Diagram embed operations ──────────────────────────────────────────────

  /**
   * A pasted Diagrams or Drawing selection as a live element, sized to the copied picture's
   * shape (element sizes are percentages of a 16:9 slide) and centred.
   */
  function addCanvasClip(clip: CanvasClip) {
    const box = fitOnSlide(clip.width / clip.height);
    const el: SlideElement = clip.kind === 'diagram'
      ? { id: uid(), type: 'diagram', ...box, diagramId: clip.fileId, pageIndex: clip.pageIndex, shapeIds: clip.shapeIds }
      : { id: uid(), type: 'drawing', ...box, drawingId: clip.fileId, title: clip.title, selection: clip.selection };
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
  }

  /** A pasted picture: stored as an encrypted attachment and placed at its own shape. */
  async function addPastedPicture(file: File) {
    const bitmap = await createImageBitmap(file).catch(() => null);
    const stored = await uploadAttachment(file);
    addImage(driveImageRef(stored.id), stored.id, bitmap ? fitOnSlide(bitmap.width / bitmap.height) : undefined);
    bitmap?.close();
  }

  function addDiagram(diagramId: string) {
    const el: DiagramElement = {
      id: uid(),
      type: 'diagram',
      x: 10, y: 10, w: 80, h: 60,
      diagramId,
      pageIndex: 0,
    };
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
  }

  // ── Sheet embed operations ────────────────────────────────────────────────

  function addSheetEmbed(attrs: SheetEmbedAttrsShape) {
    const el: import('./slideEditorTypes').SheetEmbedElement = {
      id: uid(),
      type: 'sheetEmbed',
      x: 10, y: 20, w: 80, h: 50,
      spreadsheetId: attrs.spreadsheetId,
      sheetId: attrs.sheetId,
      namedRangeId: attrs.namedRangeId,
      cachedData: attrs.cachedData ? JSON.stringify(attrs.cachedData) : null,
      cachedAt: attrs.cachedAt,
      title: attrs.title ?? null,
    };
    updateCurrentSlide((s) => ({ ...s, elements: [...s.elements, el] }));
    setSelectedElementId(el.id);
  }

  function handleEmbedCacheUpdate(elementId: string, rows: CellValue[][], fetchedAt: string) {
    updateElement(elementId, (el) => {
      if (el.type !== 'sheetEmbed') return el;
      return {
        ...el,
        cachedData: JSON.stringify(rows),
        cachedAt: fetchedAt,
      };
    });
  }

  function handleEmbedConvertToStatic(elementId: string, data: CellValue[][]) {
    // Build a plain text element summarising the table data, then remove the embed.
    const lines = data.map((row) => row.map((c) => c ?? '').join('\t')).join('\n');
    const textEl: TextElement = {
      id: uid(),
      type: 'text',
      x: 10, y: 20, w: 80, h: 50,
      content: lines,
      style: {
        fontSize: 14,
        bold: false,
        italic: false,
        underline: false,
        color: presentation.theme.textColor,
        align: 'left',
        fontFamily: 'Inter',
      },
    };
    updateCurrentSlide((s) => ({
      ...s,
      elements: [
        ...s.elements.filter((e) => e.id !== elementId),
        textEl,
      ],
    }));
    setSelectedElementId(textEl.id);
  }

  // ── Sheet-embed paste interceptor ─────────────────────────────────────────

  const { handlePaste: handleSheetPaste, dialogState: sheetPasteDialogState } = useSheetPasteInterceptor({
    onEmbed: useCallback((attrs: SheetEmbedAttrsShape) => {
      addSheetEmbed(attrs);
    // addSheetEmbed captures updateCurrentSlide which is stable per render cycle;
    // we accept the closure over the latest version.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []),
  });

  const { handlePaste: handleRichPaste, dialog: canvasPasteDialog } = useRichPaste({
    sheetPaste: handleSheetPaste,
    onLiveCanvas: (clip) => addCanvasClip(clip),
    onPicture: (file) => addPastedPicture(file),
  });

  useEffect(() => {
    const listener = (e: ClipboardEvent) => {
      // Typing in a field that is not on the slide (speaker notes, the title, a dialog) keeps
      // the browser's paste: an image or a diagram landing on the slide from there would be a
      // surprise. A text box on the slide is on the slide, so its paste is routed here.
      const target = e.target instanceof Element ? e.target : null;
      const typing = target?.closest('input, textarea, [contenteditable="true"]');
      if (typing && !typing.closest('[data-slide-canvas]')) return;
      // Synchronously: a `preventDefault` after an await is too late to stop a text box pasting
      // the clipboard's text as well.
      if (handleRichPaste(e)) e.preventDefault();
    };
    document.addEventListener('paste', listener);
    return () => document.removeEventListener('paste', listener);
  }, [handleRichPaste]);

  function deleteElement(elementId: string) {
    updateCurrentSlide((s) => ({ ...s, elements: s.elements.filter((e) => e.id !== elementId) }));
    setSelectedElementId(null);
  }

  function updateElement(elementId: string, updater: (el: SlideElement) => SlideElement) {
    updateCurrentSlide((s) => ({
      ...s,
      elements: s.elements.map((e) => e.id === elementId ? updater(e) : e),
    }));
  }

  function updateTextStyle(elementId: string, style: Partial<TextStyle>) {
    updateElement(elementId, (el) => {
      if (el.type !== 'text') return el;
      return { ...el, style: { ...el.style, ...style } };
    });
  }

  function updateElementAnimation(elementId: string, anim: Partial<ElementAnimation>) {
    updateElement(elementId, (el) => {
      const current: ElementAnimation = el.animation ?? { type: 'none', duration: 500, delay: 0 };
      return { ...el, animation: { ...current, ...anim } };
    });
  }

  function bringElementToFront() {
    if (!selectedElementId) return;
    updateCurrentSlide((s) => {
      const idx = s.elements.findIndex((e) => e.id === selectedElementId);
      if (idx < 0 || idx === s.elements.length - 1) return s;
      const els = [...s.elements];
      const [el] = els.splice(idx, 1);
      els.push(el);
      return { ...s, elements: els };
    });
  }

  function sendElementToBack() {
    if (!selectedElementId) return;
    updateCurrentSlide((s) => {
      const idx = s.elements.findIndex((e) => e.id === selectedElementId);
      if (idx <= 0) return s;
      const els = [...s.elements];
      const [el] = els.splice(idx, 1);
      els.unshift(el);
      return { ...s, elements: els };
    });
  }

  function moveElementForward() {
    if (!selectedElementId) return;
    updateCurrentSlide((s) => {
      const idx = s.elements.findIndex((e) => e.id === selectedElementId);
      if (idx < 0 || idx >= s.elements.length - 1) return s;
      const els = [...s.elements];
      [els[idx], els[idx + 1]] = [els[idx + 1], els[idx]];
      return { ...s, elements: els };
    });
  }

  function moveElementBackward() {
    if (!selectedElementId) return;
    updateCurrentSlide((s) => {
      const idx = s.elements.findIndex((e) => e.id === selectedElementId);
      if (idx <= 0) return s;
      const els = [...s.elements];
      [els[idx], els[idx - 1]] = [els[idx - 1], els[idx]];
      return { ...s, elements: els };
    });
  }

  // ── Slide master operations ──────────────────────────────────────────────

  function updateMaster(updater: (m: SlideMaster) => SlideMaster) {
    updatePresentation((p) => ({
      ...p,
      master: updater(p.master ?? makeDefaultMaster()),
    }));
  }

  function applyMasterToAllSlides() {
    const master = presentation.master ?? makeDefaultMaster();
    updatePresentation((p) => ({
      ...p,
      slides: p.slides.map((s) => ({
        ...s,
        background: { type: 'color', value: master.background },
        elements: s.elements.map((el, idx) => {
          if (el.type !== 'text') return el;
          if (idx === 0) {
            return {
              ...el,
              style: {
                ...el.style,
                fontSize: master.titleFontSize,
                bold: master.titleBold,
                color: master.titleColor,
              },
            };
          }
          return {
            ...el,
            style: {
              ...el.style,
              fontSize: master.bodyFontSize,
              bold: master.bodyBold,
              color: master.bodyColor,
            },
          };
        }),
      })),
    }));
  }

  // ── PPTX import handler ───────────────────────────────────────────────────

  async function handleImportPptx(file: File) {
    setImportError(null);
    try {
      const { importFromPptx } = await import('./pptxImport');
      const imported = await importFromPptx(file);
      setPresentation(imported);
      scheduleAutoSave(imported);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Failed to import file');
    }
  }

  // ── Selected element ─────────────────────────────────────────────────────

  const selectedElement = currentSlide?.elements.find((e) => e.id === selectedElementId) ?? null;
  const selectedElementIndex = selectedElement
    ? (currentSlide?.elements.findIndex((e) => e.id === selectedElementId) ?? -1)
    : -1;
  const elementCount = currentSlide?.elements.length ?? 0;

  const saveStatusText =
    saveStatus === 'saving' ? 'Saving…' :
    saveStatus === 'unsaved' ? 'Unsaved changes' :
    saveStatus === 'error' ? 'Save failed' :
    'All changes saved';

  const saveStatusClass =
    saveStatus === 'saving' ? styles.saveStatusSaving :
    saveStatus === 'error' ? styles.saveStatusError :
    '';

  // The toolbar as tool groups (U10, lib/editorToolbars.ts), each drawing the dividers it always
  // drew — most only appear for the kind of element selected.
  const toolbarGroups: ToolDef[] = [
    {
      id: 'lines',
      joined: true,
      render: () => (
        <>
          <LinesToolbarDropdown onAdd={addLine} />
          <ToolbarDivider />
        </>
      ),
    },
    {
      id: 'video',
      joined: true,
      render: () => selectedElement?.type === 'video' ? (
        <>
          <ToolbarDivider />
          <ToolbarGroup>
            <label className={styles.toolbarLabel} title="Autoplay">
              <input
                type="checkbox"
                checked={(selectedElement as VideoElement).autoplay}
                onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, autoplay: e.target.checked } as VideoElement))}
              />
              Autoplay
            </label>
            <label className={styles.toolbarLabel} title="Loop">
              <input
                type="checkbox"
                checked={(selectedElement as VideoElement).loop}
                onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, loop: e.target.checked } as VideoElement))}
              />
              Loop
            </label>
            <label className={styles.toolbarLabel} title="Muted">
              <input
                type="checkbox"
                checked={(selectedElement as VideoElement).muted}
                onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, muted: e.target.checked } as VideoElement))}
              />
              Muted
            </label>
            <span className={styles.toolbarLabel} title="Start time in seconds">
              Start
              <input
                type="number"
                min={0}
                step={1}
                value={(selectedElement as VideoElement).startSeconds ?? 0}
                onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, startSeconds: parseInt(e.target.value) || 0 } as VideoElement))}
                className={styles.toolbarNumberInput}
                title="Start time (seconds)"
              />
              s
            </span>
            <ToolbarButton onClick={() => deleteElement(selectedElement.id)} title="Delete video">
              <Trash2 size={15} />
            </ToolbarButton>
          </ToolbarGroup>
        </>
      ) : null,
    },
    {
      id: 'textFont',
      joined: true,
      render: () => selectedElement?.type === 'text' ? (
        <>
          <ToolbarDivider />

          {/* Font family */}
          <ToolbarSelect
            value={(selectedElement as TextElement).style.fontFamily}
            onChange={(e) => updateTextStyle(selectedElement.id, { fontFamily: e.target.value })}
            title="Font family"
            style={{ width: 120 }}
          >
            {FONT_FAMILIES.map((f) => (
              <option key={f.value} value={f.value}>{f.label}</option>
            ))}
          </ToolbarSelect>

          {/* Font size */}
          <FontSizeInput
            sizes={FONT_SIZES}
            value={(selectedElement as TextElement).style.fontSize}
            onChange={(size) => updateTextStyle(selectedElement.id, { fontSize: size })}
          />
        </>
      ) : null,
    },
    {
      id: 'textMarks',
      joined: true,
      render: () => selectedElement?.type === 'text' ? (
        <>
          <ToolbarDivider />

          {/* Bold / italic / underline / strikethrough */}
          <ToolbarGroup>
            <ToolbarButton
              active={(selectedElement as TextElement).style.bold}
              onClick={() => updateTextStyle(selectedElement.id, { bold: !(selectedElement as TextElement).style.bold })}
              title="Bold (B)"
              style={{ fontWeight: 700 }}
            >
              B
            </ToolbarButton>
            <ToolbarButton
              active={(selectedElement as TextElement).style.italic}
              onClick={() => updateTextStyle(selectedElement.id, { italic: !(selectedElement as TextElement).style.italic })}
              title="Italic (I)"
              style={{ fontStyle: 'italic' }}
            >
              I
            </ToolbarButton>
            <ToolbarButton
              active={(selectedElement as TextElement).style.underline}
              onClick={() => updateTextStyle(selectedElement.id, { underline: !(selectedElement as TextElement).style.underline })}
              title="Underline (U)"
              style={{ textDecoration: 'underline' }}
            >
              U
            </ToolbarButton>
            <ToolbarButton
              active={(selectedElement as TextElement).style.strikethrough ?? false}
              onClick={() => updateTextStyle(selectedElement.id, { strikethrough: !((selectedElement as TextElement).style.strikethrough ?? false) })}
              title="Strikethrough"
              style={{ textDecoration: 'line-through' }}
            >
              S
            </ToolbarButton>
          </ToolbarGroup>
        </>
      ) : null,
    },
    {
      id: 'textColors',
      joined: true,
      render: () => selectedElement?.type === 'text' ? (
        <>
          <ToolbarDivider />

          {/* Text color + background color */}
          <ToolbarGroup>
            <ColorPickerPopover
              color={(selectedElement as TextElement).style.color ?? '#202124'}
              onChange={(hex) => updateTextStyle(selectedElement.id, { color: hex })}
              title="Text color"
              showAlpha
            >
              <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, lineHeight: 1 }}>
                <span style={{ fontWeight: 600, fontSize: 13 }}>A</span>
                <span style={{ display: 'block', width: 14, height: 3, borderRadius: 'calc(2px * var(--radius-scale))', backgroundColor: (selectedElement as TextElement).style.color ?? 'var(--palette-gray-13)' }} />
              </span>
            </ColorPickerPopover>
            <ColorPickerPopover
              color={(selectedElement as TextElement).style.backgroundColor ?? '#fef08a'}
              onChange={(hex) => updateTextStyle(selectedElement.id, { backgroundColor: hex })}
              title="Text background color"
              showAlpha
            >
              <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, lineHeight: 1 }}>
                <span style={{ fontSize: 12 }}>&#9632;</span>
                <span style={{ display: 'block', width: 14, height: 3, borderRadius: 'calc(2px * var(--radius-scale))', backgroundColor: (selectedElement as TextElement).style.backgroundColor ?? 'var(--palette-yellow-77)' }} />
              </span>
            </ColorPickerPopover>
          </ToolbarGroup>
        </>
      ) : null,
    },
    {
      id: 'textShadow',
      joined: true,
      render: () => selectedElement?.type === 'text' ? (
        <>
          <ToolbarDivider />

          {/* Shadow */}
          <ToolbarGroup>
            <ToolbarButton
              active={(selectedElement as TextElement).style.shadow ?? false}
              onClick={() => updateTextStyle(selectedElement.id, { shadow: !((selectedElement as TextElement).style.shadow ?? false) })}
              title="Text shadow"
            >
              <span style={{ fontWeight: 700, fontSize: 13, textShadow: '1px 1px 2px rgba(0,0,0,0.6)' }}>S</span>
            </ToolbarButton>
            {(selectedElement as TextElement).style.shadow && (
              <ColorPickerPopover
                color={(selectedElement as TextElement).style.shadowColor ?? 'rgba(0,0,0,0.5)'}
                onChange={(hex) => updateTextStyle(selectedElement.id, { shadowColor: hex })}
                title="Shadow color"
                showAlpha
              >
                <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, lineHeight: 1 }}>
                  <span style={{ fontSize: 11, textShadow: '1px 1px 2px rgba(0,0,0,0.5)' }}>A</span>
                  <span style={{ display: 'block', width: 14, height: 3, borderRadius: 'calc(2px * var(--radius-scale))', backgroundColor: (selectedElement as TextElement).style.shadowColor ?? 'rgba(0,0,0,0.5)' }} />
                </span>
              </ColorPickerPopover>
            )}
          </ToolbarGroup>
        </>
      ) : null,
    },
    {
      id: 'textAlign',
      joined: true,
      render: () => selectedElement?.type === 'text' ? (
        <>
          <ToolbarDivider />

          {/* Alignment */}
          <ToolbarGroup>
            <ToolbarButton
              active={(selectedElement as TextElement).style.align === 'left'}
              onClick={() => updateTextStyle(selectedElement.id, { align: 'left' })}
              title="Align left"
            >
              <AlignLeft size={15} />
            </ToolbarButton>
            <ToolbarButton
              active={(selectedElement as TextElement).style.align === 'center'}
              onClick={() => updateTextStyle(selectedElement.id, { align: 'center' })}
              title="Align center"
            >
              <AlignCenter size={15} />
            </ToolbarButton>
            <ToolbarButton
              active={(selectedElement as TextElement).style.align === 'right'}
              onClick={() => updateTextStyle(selectedElement.id, { align: 'right' })}
              title="Align right"
            >
              <AlignRight size={15} />
            </ToolbarButton>
            <ToolbarButton
              active={(selectedElement as TextElement).style.align === 'justify'}
              onClick={() => updateTextStyle(selectedElement.id, { align: 'justify' })}
              title="Justify"
            >
              <AlignJustify size={15} />
            </ToolbarButton>
          </ToolbarGroup>
        </>
      ) : null,
    },
    {
      id: 'textLists',
      joined: true,
      render: () => selectedElement?.type === 'text' ? (
        <>
          <ToolbarDivider />

          {/* Line & paragraph spacing */}
          <LineSpacingMenu
            lineHeight={(selectedElement as TextElement).style.lineHeight}
            spaceBefore={(selectedElement as TextElement).style.spaceBefore}
            spaceAfter={(selectedElement as TextElement).style.spaceAfter}
            fontSize={(selectedElement as TextElement).style.fontSize}
            onChangeLineHeight={(lh) => updateTextStyle(selectedElement.id, { lineHeight: lh })}
            onChangeSpaceBefore={(pt) => updateTextStyle(selectedElement.id, { spaceBefore: pt })}
            onChangeSpaceAfter={(pt) => updateTextStyle(selectedElement.id, { spaceAfter: pt })}
          />

          {/* List type */}
          <ToolbarGroup>
            <ToolbarButton
              active={(selectedElement as TextElement).style.listType === 'bullet'}
              onClick={() => {
                const t = selectedElement as TextElement;
                updateTextStyle(t.id, { listType: t.style.listType === 'bullet' ? 'none' : 'bullet' });
              }}
              title="Bullet list"
            >
              <List size={15} />
            </ToolbarButton>
            <ToolbarButton
              active={(selectedElement as TextElement).style.listType === 'numbered'}
              onClick={() => {
                const t = selectedElement as TextElement;
                updateTextStyle(t.id, { listType: t.style.listType === 'numbered' ? 'none' : 'numbered' });
              }}
              title="Numbered list"
            >
              <ListOrdered size={15} />
            </ToolbarButton>
          </ToolbarGroup>
        </>
      ) : null,
    },
    {
      id: 'textDelete',
      joined: true,
      render: () => selectedElement?.type === 'text' ? (
        <>
          <ToolbarDivider />

          <ToolbarButton onClick={() => deleteElement(selectedElement.id)} title="Delete element">
            <Trash2 size={15} />
          </ToolbarButton>
        </>
      ) : null,
    },
    {
      id: 'image',
      joined: true,
      render: () => selectedElement?.type === 'image' ? (
        <>
          <ToolbarDivider />
          <ToolbarGroup>
            <ToolbarSelect
              value={(selectedElement as ImageElement).objectFit ?? 'cover'}
              onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, objectFit: e.target.value } as ImageElement))}
              title="Image fit"
            >
              <option value="cover">Cover</option>
              <option value="contain">Contain</option>
              <option value="fill">Fill</option>
            </ToolbarSelect>
          </ToolbarGroup>

          <ToolbarDivider />

          {/* Transparency */}
          <span className={styles.toolbarLabel} title="Opacity">
            Opacity
            <input
              type="range"
              min={0} max={100} step={1}
              value={Math.round(((selectedElement as ImageElement).opacity ?? 1) * 100)}
              onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, opacity: parseInt(e.target.value) / 100 } as ImageElement))}
              className={styles.toolbarSlider}
            />
            {Math.round(((selectedElement as ImageElement).opacity ?? 1) * 100)}%
          </span>

          <ToolbarDivider />

          {/* Tint */}
          <ColorPickerPopover
            color={(selectedElement as ImageElement).tintColor ?? '#ff0000'}
            onChange={(hex) => updateElement(selectedElement.id, (el) => ({ ...el, tintColor: hex } as ImageElement))}
            title="Tint color"
            showAlpha
          >
            <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, lineHeight: 1 }}>
              <span style={{ fontSize: 11 }}>Tint</span>
              <span style={{ display: 'block', width: 14, height: 3, borderRadius: 'calc(2px * var(--radius-scale))', backgroundColor: (selectedElement as ImageElement).tintColor ?? 'var(--palette-red-50-3)' }} />
            </span>
          </ColorPickerPopover>
          <input
            type="range"
            min={0} max={100} step={1}
            value={Math.round(((selectedElement as ImageElement).tintStrength ?? 0) * 100)}
            onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, tintStrength: parseInt(e.target.value) / 100 } as ImageElement))}
            className={styles.toolbarSlider}
            title="Tint strength"
          />

          <ToolbarDivider />

          {/* Color adjustments */}
          <span className={styles.toolbarLabel} title="Brightness">
            Bright
            <input
              type="range"
              min={-100} max={100} step={1}
              value={(selectedElement as ImageElement).brightness ?? 0}
              onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, brightness: parseInt(e.target.value) } as ImageElement))}
              className={styles.toolbarSlider}
            />
          </span>
          <span className={styles.toolbarLabel} title="Contrast">
            Contrast
            <input
              type="range"
              min={-100} max={100} step={1}
              value={(selectedElement as ImageElement).contrast ?? 0}
              onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, contrast: parseInt(e.target.value) } as ImageElement))}
              className={styles.toolbarSlider}
            />
          </span>
          <span className={styles.toolbarLabel} title="Saturation">
            Sat
            <input
              type="range"
              min={-100} max={100} step={1}
              value={(selectedElement as ImageElement).saturation ?? 0}
              onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, saturation: parseInt(e.target.value) } as ImageElement))}
              className={styles.toolbarSlider}
            />
          </span>

          <ToolbarDivider />

          {/* White balance */}
          <span className={styles.toolbarLabel} title="White balance (warm/cool)">
            Warm
            <input
              type="range"
              min={-100} max={100} step={1}
              value={(selectedElement as ImageElement).warmth ?? 0}
              onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, warmth: parseInt(e.target.value) } as ImageElement))}
              className={styles.toolbarSlider}
            />
          </span>

          <ToolbarDivider />
          <ToolbarButton onClick={() => deleteElement(selectedElement.id)} title="Delete image">
            <Trash2 size={15} />
          </ToolbarButton>
        </>
      ) : null,
    },
    {
      id: 'shape',
      joined: true,
      render: () => selectedElement?.type === 'shape' ? (
        <>
          <ToolbarDivider />
          <ToolbarGroup>
            <ColorPickerPopover
              color={(selectedElement as ShapeElement).fill}
              onChange={(hex) => updateElement(selectedElement.id, (el) => ({ ...el, fill: hex } as ShapeElement))}
              title="Fill color"
              showAlpha
            >
              <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, lineHeight: 1 }}>
                <span style={{ fontSize: 12 }}>&#9632;</span>
                <span style={{ display: 'block', width: 14, height: 3, borderRadius: 'calc(2px * var(--radius-scale))', backgroundColor: (selectedElement as ShapeElement).fill }} />
              </span>
            </ColorPickerPopover>
            <ColorPickerPopover
              color={(selectedElement as ShapeElement).stroke === 'transparent' ? '#000000' : (selectedElement as ShapeElement).stroke}
              onChange={(hex) => updateElement(selectedElement.id, (el) => ({ ...el, stroke: hex } as ShapeElement))}
              title="Outline color"
              showAlpha
            >
              <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, lineHeight: 1 }}>
                <span style={{ fontSize: 12 }}>&#9633;</span>
                <span style={{ display: 'block', width: 14, height: 3, borderRadius: 'calc(2px * var(--radius-scale))', backgroundColor: (selectedElement as ShapeElement).stroke === 'transparent' ? 'var(--palette-gray-0)' : (selectedElement as ShapeElement).stroke }} />
              </span>
            </ColorPickerPopover>
          </ToolbarGroup>
          <ToolbarDivider />
          <span className={styles.toolbarLabel}>Outline</span>
          <ToolbarGroup>
            <ToolbarButton
              onClick={() => updateElement(selectedElement.id, (el) => ({ ...el, strokeWidth: Math.max(0, (el as ShapeElement).strokeWidth - 1) } as ShapeElement))}
              disabled={(selectedElement as ShapeElement).strokeWidth <= 0}
              title="Decrease outline width"
            >
              <Minus size={12} />
            </ToolbarButton>
            <span className={styles.stepperValue}>{(selectedElement as ShapeElement).strokeWidth}px</span>
            <ToolbarButton
              onClick={() => updateElement(selectedElement.id, (el) => ({ ...el, strokeWidth: Math.min(20, (el as ShapeElement).strokeWidth + 1) } as ShapeElement))}
              disabled={(selectedElement as ShapeElement).strokeWidth >= 20}
              title="Increase outline width"
            >
              <Plus size={12} />
            </ToolbarButton>
          </ToolbarGroup>
          <ToolbarSelect
            value={(selectedElement as ShapeElement).strokeDash ?? ''}
            onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, strokeDash: e.target.value } as ShapeElement))}
            title="Line style"
          >
            <option value="">Solid</option>
            <option value="4 4">Dashed</option>
            <option value="2 2">Dotted</option>
            <option value="8 4 2 4">Dash · dot</option>
            <option value="8 4 2 4 2 4">Dash · dot · dot</option>
          </ToolbarSelect>
          <ToolbarDivider />
          <ToolbarButton onClick={() => deleteElement(selectedElement.id)} title="Delete element">
            <Trash2 size={15} />
          </ToolbarButton>
        </>
      ) : null,
    },
    {
      id: 'line',
      joined: true,
      render: () => selectedElement?.type === 'line' ? (
        <>
          <ToolbarDivider />
          <ToolbarGroup>
            <ColorPickerPopover
              color={(selectedElement as LineElement).stroke}
              onChange={(hex) => updateElement(selectedElement.id, (el) => ({ ...el, stroke: hex } as LineElement))}
              title="Line color"
              showAlpha
            >
              <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, lineHeight: 1 }}>
                <span style={{ fontSize: 12 }}>&#9633;</span>
                <span style={{ display: 'block', width: 14, height: 3, borderRadius: 'calc(2px * var(--radius-scale))', backgroundColor: (selectedElement as LineElement).stroke }} />
              </span>
            </ColorPickerPopover>
          </ToolbarGroup>
          <ToolbarDivider />
          <ToolbarGroup>
            <ToolbarButton
              onClick={() => updateElement(selectedElement.id, (el) => ({ ...el, strokeWidth: Math.max(1, (el as LineElement).strokeWidth - 1) } as LineElement))}
              disabled={(selectedElement as LineElement).strokeWidth <= 1}
              title="Decrease line width"
            >
              <Minus size={12} />
            </ToolbarButton>
            <span className={styles.stepperValue}>{(selectedElement as LineElement).strokeWidth}px</span>
            <ToolbarButton
              onClick={() => updateElement(selectedElement.id, (el) => ({ ...el, strokeWidth: Math.min(20, (el as LineElement).strokeWidth + 1) } as LineElement))}
              disabled={(selectedElement as LineElement).strokeWidth >= 20}
              title="Increase line width"
            >
              <Plus size={12} />
            </ToolbarButton>
          </ToolbarGroup>
          <ToolbarSelect
            value={(selectedElement as LineElement).strokeDash ?? ''}
            onChange={(e) => updateElement(selectedElement.id, (el) => ({ ...el, strokeDash: e.target.value || undefined } as LineElement))}
            title="Line style"
          >
            <option value="">Solid</option>
            <option value="4 4">Dashed</option>
            <option value="2 2">Dotted</option>
            <option value="8 4 2 4">Dash · dot</option>
            <option value="8 4 2 4 2 4">Dash · dot · dot</option>
          </ToolbarSelect>
          <ToolbarDivider />
          <ToolbarButton onClick={() => deleteElement(selectedElement.id)} title="Delete line">
            <Trash2 size={15} />
          </ToolbarButton>
        </>
      ) : null,
    },
    {
      id: 'arrange',
      joined: true,
      render: () => selectedElement ? (
        <>
          <ToolbarDivider />
          <ToolbarGroup>
            <ToolbarButton
              onClick={sendElementToBack}
              disabled={selectedElementIndex <= 0}
              title="Send to back"
            >
              <ArrowDownToLine size={14} />
            </ToolbarButton>
            <ToolbarButton
              onClick={moveElementBackward}
              disabled={selectedElementIndex <= 0}
              title="Send backward"
            >
              <ArrowDown size={14} />
            </ToolbarButton>
            <ToolbarButton
              onClick={moveElementForward}
              disabled={selectedElementIndex >= elementCount - 1}
              title="Bring forward"
            >
              <ArrowUp size={14} />
            </ToolbarButton>
            <ToolbarButton
              onClick={bringElementToFront}
              disabled={selectedElementIndex >= elementCount - 1}
              title="Bring to front"
            >
              <ArrowUpToLine size={14} />
            </ToolbarButton>
          </ToolbarGroup>
        </>
      ) : null,
    },
    {
      id: 'animation',
      joined: true,
      render: () => selectedElement ? (
        <>
          <ToolbarDivider />
          <Zap size={14} style={{ color: 'var(--color-text-muted)', flexShrink: 0 }} />
          <ToolbarSelect
            value={selectedElement.animation?.type ?? 'none'}
            onChange={(e) =>
              updateElementAnimation(selectedElement.id, { type: e.target.value as ElementAnimation['type'] })
            }
            title="Entry animation"
          >
            <option value="none">No animation</option>
            <option value="fade">Fade in</option>
            <option value="fly-in">Fly in</option>
            <option value="zoom">Zoom in</option>
          </ToolbarSelect>
          {selectedElement.animation?.type === 'fly-in' && (
            <ToolbarSelect
              value={selectedElement.animation.direction ?? 'left'}
              onChange={(e) =>
                updateElementAnimation(selectedElement.id, { direction: e.target.value as ElementAnimation['direction'] })
              }
              title="Direction"
            >
              <option value="left">From left</option>
              <option value="right">From right</option>
              <option value="top">From top</option>
              <option value="bottom">From bottom</option>
            </ToolbarSelect>
          )}
          {selectedElement.animation && selectedElement.animation.type !== 'none' && (
            <>
              <span className={styles.toolbarLabel} title="Duration (ms)">
                Duration
                <input
                  type="number"
                  min={100}
                  max={2000}
                  step={100}
                  value={selectedElement.animation.duration}
                  onChange={(e) =>
                    updateElementAnimation(selectedElement.id, { duration: parseInt(e.target.value) || 500 })
                  }
                  className={styles.toolbarNumberInput}
                  title="Duration in milliseconds"
                />
                ms
              </span>
              <span className={styles.toolbarLabel} title="Delay (ms)">
                Delay
                <input
                  type="number"
                  min={0}
                  max={2000}
                  step={100}
                  value={selectedElement.animation.delay}
                  onChange={(e) =>
                    updateElementAnimation(selectedElement.id, { delay: parseInt(e.target.value) || 0 })
                  }
                  className={styles.toolbarNumberInput}
                  title="Delay in milliseconds"
                />
                ms
              </span>
            </>
          )}
        </>
      ) : null,
    },
    {
      id: 'background',
      joined: true,
      render: () => (
        <>
          {/* Background */}
          <ToolbarDivider />
          <FillPicker
            background={currentSlide.background}
            onChange={(bg) => updateCurrentSlide((s) => ({ ...s, background: bg }))}
            theme={presentation.theme}
          />
        </>
      ),
    },
    {
      id: 'transition',
      joined: true,
      render: () => (
        <>
          {/* Transition */}
          <ToolbarDivider />
          <ToolbarSelect
            value={currentSlide.transition}
            onChange={(e) => updateCurrentSlide((s) => ({ ...s, transition: e.target.value as Slide['transition'] }))}
            title="Slide transition"
          >
            <option value="none">No transition</option>
            <option value="fade">Fade</option>
            <option value="dissolve">Dissolve</option>
            <option value="slide">Slide Right</option>
            <option value="slide-left">Slide Left</option>
            <option value="flip">Flip</option>
            <option value="cube">Cube</option>
            <option value="gallery">Gallery</option>
            <option value="pixelate">Pixelate</option>
            <option value="cover">Cover</option>
            <option value="wipe">Wipe</option>
            <option value="zoom">Zoom</option>
          </ToolbarSelect>
        </>
      ),
    },
  ];

  // The one button each group folds into when the window is narrow (issue #57). The alignment
  // button shows the alignment the selected text has.
  const textAlign = selectedElement?.type === 'text' ? (selectedElement as TextElement).style.align : undefined;
  const AlignIcon = textAlign === 'center' ? AlignCenter : textAlign === 'right' ? AlignRight : textAlign === 'justify' ? AlignJustify : AlignLeft;
  const foldIcons: Record<string, React.ReactNode> = {
    video: <Video size={15} />,
    textFont: <Type size={15} />,
    textMarks: <Bold size={15} />,
    textColors: <Baseline size={15} />,
    textAlign: <AlignIcon size={15} />,
    textLists: <List size={15} />,
    image: <ImageIcon size={15} />,
    shape: <Square size={15} />,
    line: <Minus size={15} />,
    arrange: <Layers size={15} />,
    animation: <Zap size={15} />,
  };
  const toolbarTools: ToolDef[] = toolbarGroups.map(tool => foldIcons[tool.id]
    ? { ...tool, collapse: { icon: foldIcons[tool.id], panel: () => withoutLeadingDivider(tool.render()) } }
    : tool);

  if (isLoading) return <div style={{ padding: '2rem' }}>Loading presentation…</div>;

  if (slideNotFound) {
    return (
      <div style={{ padding: '2rem', textAlign: 'center' }}>
        <p>Presentation not found</p>
        <Button variant="ghost" icon={<ArrowLeft size={16} />} onClick={exitEditor}>
          Back to Drive
        </Button>
      </div>
    );
  }

  // ── Presenter mode ───────────────────────────────────────────────────────

  if (presenterMode) {
    return (
      <PresenterView
        presentation={presentation}
        onExit={() => setPresenterMode(false)}
      />
    );
  }

  const master = presentation.master ?? makeDefaultMaster();

  const railPanels: RailPanel[] = [
    {
      id: 'layout',
      title: 'Layout',
      icon: <LayoutTemplate size={14} />,
      side: 'right',
      tour: 'slides-layout',
      content: (
          <div className={styles.layoutPanel}>
            <div className={styles.layoutGrid}>
              {SLIDE_LAYOUTS.map((layout) => (
                <button
                  key={layout.id}
                  className={styles.layoutCard}
                  onClick={() => applyLayout(layout)}
                  title={layout.name}
                >
                  <div className={styles.layoutCardPreview}>
                    <LayoutPreview shapes={layout.preview} />
                  </div>
                  <span className={styles.layoutCardName}>{layout.name}</span>
                </button>
              ))}
            </div>
          </div>
      ),
    },
    {
      id: 'theme',
      title: 'Theme',
      icon: <Palette size={14} />,
      side: 'right',
      content: (
          <div className={styles.themePanel}>
            <div className={styles.themeGrid}>
              <button
                className={`${styles.themeCard} ${styles.themeCardNew}`}
                onClick={() => setThemeDialogState({ mode: 'create', theme: null })}
                title="Create a new theme from scratch"
              >
                <div className={styles.themeCardNewPreview}>
                  <Plus size={20} />
                </div>
                <span className={styles.themeCardName}>New theme</span>
              </button>
              {(dbThemesData?.themes ?? []).map((t) => (
                <div
                  key={t.id}
                  className={`${styles.themeCard} ${presentation.theme.name === t.name ? styles.themeCardActive : ''}`}
                  onClick={() => applyTheme(dbThemeToTheme(t))}
                  title={t.name}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') applyTheme(dbThemeToTheme(t)); }}
                >
                  <button
                    className={styles.themeCardManageBtn}
                    onClick={(e) => { e.stopPropagation(); setThemeDialogState({ mode: t.isSystem ? 'view' : 'edit', theme: t }); }}
                    title={t.isSystem ? 'View theme' : 'Edit theme'}
                  >
                    {t.isSystem ? <Eye size={11} /> : <Pencil size={11} />}
                  </button>
                  <div className={styles.themeCardPreview}>
                    <ThemePreview theme={t} />
                  </div>
                  <span className={styles.themeCardName}>{t.name}</span>
                </div>
              ))}
            </div>
          </div>
      ),
    },
    {
      id: 'insert',
      title: 'Insert',
      icon: <PlusSquare size={14} />,
      side: 'right',
      content: (
          <div className={styles.insertPanel}>
            <div className={styles.insertSection}>
              <span className={styles.insertSectionLabel}>Text</span>
              <button
                className={styles.insertBtn}
                onClick={addTextBox}
                draggable
                onDragStart={(e) => e.dataTransfer.setData('application/x-slide-insert', JSON.stringify({ kind: 'text' }))}
              >
                <Type size={15} />
                <span>Text Box</span>
              </button>
            </div>
            <div className={styles.insertSection}>
              <span className={styles.insertSectionLabel}>Media</span>
              <button className={styles.insertBtn} onClick={() => setImageDialogOpen(true)}>
                <ImageIcon size={15} />
                <span>Image</span>
              </button>
              <button className={styles.insertBtn} onClick={() => { setVideoUrlInput(''); setVideoDialogOpen(true); }}>
                <Video size={15} />
                <span>Video</span>
              </button>
              <button className={styles.insertBtn} onClick={() => setSheetDialogOpen(true)}>
                <Table2 size={15} />
                <span>Sheet</span>
              </button>
              <button className={styles.insertBtn} onClick={() => setDiagramDialogOpen(true)}>
                <Network size={15} />
                <span>Diagram</span>
              </button>
            </div>
            {SHAPE_GROUPS.map((group) => (
              <div key={group.key} className={styles.insertSection}>
                <span className={styles.insertSectionLabel}>{group.label}</span>
                <div className={styles.shapesGrid}>
                  {Object.entries(SHAPE_CATALOG)
                    .filter(([, def]) => def.group === group.key)
                    .map(([id, def]) => (
                      <button
                        key={id}
                        className={styles.shapeBtn}
                        title={def.label}
                        onClick={() => addShape(id)}
                        draggable
                        onDragStart={(e) => e.dataTransfer.setData('application/x-slide-insert', JSON.stringify({ kind: 'shape', shape: id }))}
                      >
                        <svg viewBox="0 0 100 100" width="100%" height="100%" preserveAspectRatio="none">
                          <path
                            d={def.path}
                            fill="var(--color-accent)"
                            stroke="none"
                          />
                        </svg>
                      </button>
                    ))}
                </div>
              </div>
            ))}
          </div>
      ),
    },
    {
      id: 'master',
      title: 'Slide master',
      icon: <Stamp size={14} />,
      side: 'right',
      content: masterMode ? (
        <div className={styles.masterPanel}>
          <div className={styles.masterSection}>
            <label className={styles.masterLabel}>Background</label>
            <div className={styles.masterRow}>
              <input
                type="color"
                className={styles.colorPicker}
                value={master.background}
                onChange={(e) => updateMaster((m) => ({ ...m, background: e.target.value }))}
              />
              <span className={styles.masterColorVal}>{master.background}</span>
            </div>
          </div>

          <div className={styles.masterSection}>
            <label className={styles.masterLabel}>Title Style</label>
            <div className={styles.masterRow}>
              <span className={styles.masterFieldLabel}>Size</span>
              <input
                type="number"
                min={10}
                max={120}
                value={master.titleFontSize}
                onChange={(e) => updateMaster((m) => ({ ...m, titleFontSize: parseInt(e.target.value) || 40 }))}
                className={styles.masterNumberInput}
              />
            </div>
            <div className={styles.masterRow}>
              <span className={styles.masterFieldLabel}>Bold</span>
              <input
                type="checkbox"
                checked={master.titleBold}
                onChange={(e) => updateMaster((m) => ({ ...m, titleBold: e.target.checked }))}
              />
            </div>
            <div className={styles.masterRow}>
              <span className={styles.masterFieldLabel}>Color</span>
              <input
                type="color"
                className={styles.colorPicker}
                value={master.titleColor}
                onChange={(e) => updateMaster((m) => ({ ...m, titleColor: e.target.value }))}
              />
            </div>
          </div>

          <div className={styles.masterSection}>
            <label className={styles.masterLabel}>Body Style</label>
            <div className={styles.masterRow}>
              <span className={styles.masterFieldLabel}>Size</span>
              <input
                type="number"
                min={8}
                max={80}
                value={master.bodyFontSize}
                onChange={(e) => updateMaster((m) => ({ ...m, bodyFontSize: parseInt(e.target.value) || 24 }))}
                className={styles.masterNumberInput}
              />
            </div>
            <div className={styles.masterRow}>
              <span className={styles.masterFieldLabel}>Bold</span>
              <input
                type="checkbox"
                checked={master.bodyBold}
                onChange={(e) => updateMaster((m) => ({ ...m, bodyBold: e.target.checked }))}
              />
            </div>
            <div className={styles.masterRow}>
              <span className={styles.masterFieldLabel}>Color</span>
              <input
                type="color"
                className={styles.colorPicker}
                value={master.bodyColor}
                onChange={(e) => updateMaster((m) => ({ ...m, bodyColor: e.target.value }))}
              />
            </div>
          </div>

          <button className={styles.masterApplyBtn} onClick={applyMasterToAllSlides}>
            Apply to All Slides
          </button>
          <p className={styles.masterHint}>
            New slides will use the master background. &quot;Apply to All&quot; updates backgrounds and text styles across all slides.
          </p>
        </div>
      ) : (
        <p className={styles.panelEmpty}>Turn on Slide Master in the toolbar to edit the master.</p>
      ),
    },
  ];

  return (
    <div className={styles.editorWrapper}>
      {/* Hidden PPTX file input */}
      <input
        ref={importInputRef}
        type="file"
        accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation"
        style={{ display: 'none' }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) handleImportPptx(file);
          e.target.value = '';
        }}
      />

      {/* Top bar */}
      <div className={styles.topBar}>
        <HamburgerMenu
          titleInputRef={titleInputRef}
          onSave={handleManualSave}
          onNewPresentation={handleNewPresentation}
          onNewFromTemplate={() => setShowNewFromTemplate(true)}
          onDuplicate={handleDuplicate}
          onImport={() => importInputRef.current?.click()}
          onExportPptx={() => { void exportAsPptx(title || 'presentation', presentationRef.current); }}
          onExportTemplate={() => setShowTemplateExport(true)}
          onExportPdf={() => { void handleExportPdf(); }}
          onShare={() => setShowShareDialog(true)}
          onNewSlide={addSlide}
          onDuplicateSlide={duplicateSlide}
          onDeleteSlide={deleteSlide}
          onMoveSlide={moveSlide}
          canMoveSlideUp={selectedSlideIdx > 0}
          canMoveSlideDown={selectedSlideIdx < presentation.slides.length - 1}
          canDeleteSlide={presentation.slides.length > 1}
          onApplyLayout={applyLayout}
          onInsertTextBox={addTextBox}
          onInsertShape={addShape}
          onInsertLine={addLine}
          onInsertImage={() => setImageDialogOpen(true)}
          onInsertVideo={() => { setVideoUrlInput(''); setVideoDialogOpen(true); }}
          onInsertSheet={() => setSheetDialogOpen(true)}
          onInsertDiagram={() => setDiagramDialogOpen(true)}
          hasSelection={!!selectedElement}
          onBringToFront={bringElementToFront}
          onMoveForward={moveElementForward}
          onMoveBackward={moveElementBackward}
          onSendToBack={sendElementToBack}
          onDeleteElement={() => { if (selectedElementId) deleteElement(selectedElementId); }}
          rightPanelTab={openSidePanel}
          onSelectPanel={(id) => panels.open(id)}
          masterMode={masterMode}
          onToggleMaster={() => { setMasterMode((v) => !v); setSelectedElementId(null); }}
          zoom={zoom}
          onZoomChange={setZoom}
          onPresent={() => setPresenterMode(true)}
        />

        <Button variant="ghost" icon={<ArrowLeft size={16} />} onClick={handleBack} className={styles.backBtn}>
          Slides
        </Button>

        <div className={styles.titleArea}>
          <span className={styles.classicIcon}><Presentation size={18} color="var(--color-rose, #e11d48)" /></span>
          <EditorDocIcon app="slides" />
          <input
            ref={titleInputRef}
            className={styles.titleInput}
            value={title}
            onChange={handleTitleChange}
            onBlur={handleTitleBlur}
            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            placeholder="Untitled presentation"
          />
          {isTemplate && <TemplateBadge app="slides" />}
        </div>

        <EditorSaveState
          state={saveStatus === 'saving' ? 'saving' : saveStatus === 'unsaved' ? 'unsaved' : saveStatus === 'error' ? 'error' : 'saved'}
          className={`${styles.saveStatus} ${saveStatusClass}`}
          classic={saveStatusText}
        />

        <div className={styles.actions}>
          {isTemplate && slideId && (
            <UseTemplateButton
              app="slides"
              templateId={slideId}
              title={title}
              folderId={officeFileMeta?.folderId ?? null}
              flush={() => contentMutation.mutateAsync({ content: JSON.stringify(presentationRef.current) })}
            />
          )}
          {/* Master toggle */}
          <Button
            variant={masterMode ? 'primary' : 'secondary'}
            icon={<LayoutTemplate size={16} />}
            onClick={() => { setMasterMode((v) => !v); setSelectedElementId(null); }}
            title="Slide Master"
          >
            Master
          </Button>


          {/* Export + Import */}
          <div className={styles.dropdownTrigger} ref={exportRef}>
            <Button variant="secondary" icon={<Download size={16} />} onClick={() => setExportOpen((v) => !v)} data-tour="slides-export">
              Export <ChevronDown size={14} />
            </Button>
            {exportOpen && (
              <div className={styles.dropdownMenu}>
                <button
                  className={styles.dropdownItem}
                  onClick={async () => {
                    setExportOpen(false);
                    await exportAsPptx(title || 'presentation', presentation);
                  }}
                >
                  PowerPoint (.pptx)
                </button>
                <button
                  className={styles.dropdownItem}
                  disabled={exportingPdf}
                  onClick={() => {
                    setExportOpen(false);
                    void handleExportPdf();
                  }}
                >
                  {exportingPdf ? 'Preparing PDF…' : 'PDF (.pdf)'}
                </button>
              </div>
            )}
          </div>

          <Button
            variant="secondary"
            icon={<Upload size={16} />}
            onClick={() => importInputRef.current?.click()}
            title="Import PPTX"
          >
            Import
          </Button>

          <ShareButton users={remoteUsers} onShare={() => setShowShareDialog(true)} data-tour="share" />

          <Button icon={<Play size={16} />} onClick={() => setPresenterMode(true)} data-tour="slides-present">
            Present
          </Button>
          <EditorShellActions />
        </div>
      </div>

      {showNewFromTemplate && (
        <NewSlideFromTemplateModal
          onClose={() => setShowNewFromTemplate(false)}
          folderId={officeFileMeta?.folderId ?? null}
        />
      )}
      {showTemplateExport && (
        <SaveTemplateAsDialog
          app="slides"
          title={title}
          build={() => {
            const pres = presentationRef.current;
            return buildDeckPackage(pres, JSON.stringify(pres), 'template');
          }}
          onClose={() => setShowTemplateExport(false)}
        />
      )}

      {/* Import error banner */}
      {importError && (
        <div className={styles.errorBanner}>
          {importError}
          <button onClick={() => setImportError(null)} className={styles.errorBannerClose}>✕</button>
        </div>
      )}

      {/* Toolbar */}
      <RichTextToolbar>
        <ToolbarItems editor="slides" tools={toolbarTools} divider={<ToolbarDivider />} />
      </RichTextToolbar>

      {/* Main area */}
      <div className={styles.mainArea}>
        {/* Slide panel */}
        <div className={styles.slidePanel} data-tour="slides-list">
          <div className={styles.slidePanelHeader}>
            <span>Slides ({presentation.slides.length})</span>
            <button className={styles.slidePanelBtn} onClick={addSlide} title="Add slide"><Plus size={14} /></button>
          </div>
          <div className={styles.slidePanelList} ref={slideRailRef}>
            {presentation.slides.map((slide, idx) => (
              <div
                key={slide.id}
                data-slide-index={idx}
                draggable
                className={[
                  styles.slideThumbnail,
                  idx === selectedSlideIdx ? styles.slideThumbnailActive : '',
                  dragOverIdx === idx && dragSrcIdx.current !== idx ? styles.slideThumbnailDropTarget : '',
                ].join(' ')}
                onClick={() => { setSelectedSlideIdx(idx); setSelectedElementId(null); }}
                onDragStart={(e) => handleSlideDragStart(e, idx)}
                onDragOver={(e) => handleSlideDragOver(e, idx)}
                onDrop={(e) => handleSlideDrop(e, idx)}
                onDragEnd={handleSlideDragEnd}
              >
                <span className={styles.slideThumbnailNum}>{idx + 1}</span>
                <SlideThumbnail slide={slide} />
                {remoteUsers.some(u => u.slideIndex === idx) && (
                  <div className={styles.slideUserAvatars}>
                    {remoteUsers.filter(u => u.slideIndex === idx).slice(0, 3).map(u => (
                      <span key={u.clientId} className={styles.slideUserAvatar} style={{ backgroundColor: u.color }} title={u.name}>
                        {u.name[0]?.toUpperCase() ?? '?'}
                      </span>
                    ))}
                  </div>
                )}
                {slide.transition !== 'none' && (
                  <span className={styles.slideTransitionBadge} title={slide.transition}>
                    {slide.transition === 'fade'      && <Layers size={8} />}
                    {slide.transition === 'dissolve'  && <Sun size={8} />}
                    {slide.transition === 'slide'     && <ArrowRight size={8} />}
                    {slide.transition === 'slide-left'&& <ArrowLeft size={8} />}
                    {slide.transition === 'flip'      && <RotateCcw size={8} />}
                    {slide.transition === 'cube'      && <Box size={8} />}
                    {slide.transition === 'gallery'   && <Images size={8} />}
                    {slide.transition === 'pixelate'  && <Grid size={8} />}
                    {slide.transition === 'cover'     && <ChevronsRight size={8} />}
                    {slide.transition === 'wipe'      && <Eraser size={8} />}
                    {slide.transition === 'zoom'      && <ZoomIn size={8} />}
                  </span>
                )}
              </div>
            ))}
          </div>
          <div className={styles.slidePanelFooter}>
            <button className={styles.slidePanelBtn} onClick={() => moveSlide(-1)} disabled={selectedSlideIdx === 0} title="Move up"><ChevronUp size={14} /></button>
            <button className={styles.slidePanelBtn} onClick={() => moveSlide(1)} disabled={selectedSlideIdx >= presentation.slides.length - 1} title="Move down"><ChevronDown size={14} /></button>
            <button className={styles.slidePanelBtn} onClick={duplicateSlide} title="Duplicate slide"><Copy size={14} /></button>
            <button className={styles.slidePanelBtn} onClick={deleteSlide} disabled={presentation.slides.length <= 1} title="Delete slide"><Trash2 size={14} /></button>
          </div>
        </div>

        <PanelRail
          panels={railPanels}
          sides={SLIDE_SIDES}
          layout={panels.layout}
          onLayoutChange={panels.setLayout}
          defaultExpanded={SLIDE_PANELS_OPEN}
          className={styles.panelHost}
        >
          {/* Canvas area */}
          <div className={`${styles.canvasArea} ${zoom !== 100 ? styles.canvasAreaZoomed : ''}`}>
            <div style={zoom !== 100 ? { width: `${900 * zoom / 100}px`, flexShrink: 0 } : { width: '100%' }}>
              {currentSlide && (
                <SlideCanvas
                  slide={currentSlide}
                  selectedElementId={selectedElementId}
                  editingElementId={editingElementId}
                  editingInitialText={editingInitialText}
                  spellCheck={spellCheck}
                  onSelectElement={setSelectedElementId}
                  onStartEdit={(id) => { setEditingInitialText(null); setEditingElementId(id); }}
                  onStopEdit={() => { setEditingElementId(null); setEditingInitialText(null); }}
                  onUpdateElement={updateElement}
                  onClickBackground={() => { setSelectedElementId(null); setEditingElementId(null); setEditingInitialText(null); }}
                  onEmbedCacheUpdate={handleEmbedCacheUpdate}
                  onEmbedConvertToStatic={handleEmbedConvertToStatic}
                  onEmbedRemove={deleteElement}
                  onInsertDrop={handleInsertDrop}
                />
              )}
            </div>
          </div>
        </PanelRail>
      </div>

      {/* Bottom notes bar */}
      <div className={styles.notesBar} data-tour="slides-notes">
        <span className={styles.notesBarLabel}>Notes</span>
        <textarea
          className={styles.notesArea}
          placeholder="Add speaker notes for this slide…"
          spellCheck={spellCheck}
          value={currentSlide?.notes ?? ''}
          onChange={(e) => updateCurrentSlide((s) => ({ ...s, notes: e.target.value }))}
        />
      </div>

      {/* Status bar */}
      <div className={styles.statusBar}>
        <div className={styles.statusBarSpacer} />
        <ZoomSlider value={zoom} onChange={setZoom} />
      </div>

      {canvasPasteDialog}

      {sheetPasteDialogState && (
        <PasteChoiceDialog
          previewData={sheetPasteDialogState.previewData}
          onPasteAsTable={sheetPasteDialogState.onPasteAsTable}
          onPasteAsEmbed={sheetPasteDialogState.onPasteAsEmbed}
          onClose={sheetPasteDialogState.onClose}
        />
      )}

      {sheetDialogOpen && (
        <InsertSheetDialog
          onInsert={(attrs) => { addSheetEmbed(attrs); setSheetDialogOpen(false); }}
          onClose={() => setSheetDialogOpen(false)}
        />
      )}

      {imageDialogOpen && (
        <InsertImageDialog
          onInsert={({ src, driveFileId }) => {
            // Reference the Drive file rather than storing the image; `src` is
            // the fallback for an image the picker could not store.
            addImage(driveFileId ? driveImageRef(driveFileId) : src, driveFileId);
            setImageDialogOpen(false);
          }}
          onClose={() => setImageDialogOpen(false)}
        />
      )}

      {videoDialogOpen && (
        <div className={styles.dialogOverlay} onClick={() => setVideoDialogOpen(false)}>
          <div className={styles.dialogBox} onClick={(e) => e.stopPropagation()}>
            <div className={styles.dialogTitle}>Insert Video</div>
            <p className={styles.dialogHint}>Paste a YouTube, Vimeo, Loom, or direct video URL.</p>
            <input
              className={styles.dialogInput}
              type="url"
              placeholder="https://www.youtube.com/watch?v=…"
              value={videoUrlInput}
              onChange={(e) => setVideoUrlInput(e.target.value)}
              autoFocus
              onKeyDown={(e) => {
                if (e.key === 'Enter' && videoUrlInput.trim()) {
                  addVideo(videoUrlInput.trim());
                  setVideoDialogOpen(false);
                } else if (e.key === 'Escape') {
                  setVideoDialogOpen(false);
                }
              }}
            />
            <div className={styles.dialogActions}>
              <button className={styles.dialogCancelBtn} onClick={() => setVideoDialogOpen(false)}>Cancel</button>
              <button
                className={styles.dialogConfirmBtn}
                disabled={!videoUrlInput.trim()}
                onClick={() => {
                  if (videoUrlInput.trim()) {
                    addVideo(videoUrlInput.trim());
                    setVideoDialogOpen(false);
                  }
                }}
              >
                Insert
              </button>
            </div>
          </div>
        </div>
      )}

      {diagramDialogOpen && (
        <InsertDiagramDialog
          onInsert={(diagramId) => { addDiagram(diagramId); setDiagramDialogOpen(false); }}
          onClose={() => setDiagramDialogOpen(false)}
        />
      )}

      {themeDialogState && (
        <ThemeEditorDialog
          mode={themeDialogState.mode}
          theme={themeDialogState.theme}
          saving={createThemeMutation.isPending || updateThemeMutation.isPending || deleteThemeMutation.isPending}
          onClose={() => setThemeDialogState(null)}
          onCreate={(body) => createThemeMutation.mutate(body)}
          onSave={(body) => { if (themeDialogState.theme) updateThemeMutation.mutate({ id: themeDialogState.theme.id, body }); }}
          onDelete={() => { if (themeDialogState.theme) deleteThemeMutation.mutate(themeDialogState.theme.id); }}
          onDuplicate={(body) => createThemeMutation.mutate(body)}
        />
      )}

      {showShareDialog && officeFileMeta && (
        <ShareDialog
          resource={officeFileMeta}
          resourceType="file"
          onClose={() => setShowShareDialog(false)}
        />
      )}

      <VersionConflictDialog
        guard={versionGuard}
        noun="presentation"
        onSave={() => contentMutation.mutate({ content: JSON.stringify(presentationRef.current) })}
        // Nothing here is worth asking about on the way out: they just gave it up.
        onReload={() => { hasEditedRef.current = false; }}
      />
    </div>
  );
}

