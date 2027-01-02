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
  Bold, Baseline, Undo2, Redo2,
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
import {
  slidesApi, driveAutosaveEncryptedBytes, mintFileKey, canEncryptFor,
} from '@/lib/api';
import { discardUnsent } from '@/lib/offlineFiles';
import { VersionConflictDialog } from '@/components/VersionConflictDialog';
import { withOoxmlExtension } from '@/lib/officeFormats';
import { TemplateBadge, UseTemplateButton } from '@/components/editorChrome/TemplateControls';
import dynamic from 'next/dynamic';
import { ShareDialog } from '@/app/(apps)/drive/ShareDialog';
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
  makeDefaultMaster,
  masterForNewText,
  uid,
} from './slideEditorConstants';
import { slideBackgroundStyle, dbThemeToTheme, getVideoEmbedInfo, fitOnSlide } from './slideEditorHelpers';
import { exportAsPptx } from './pptxExport';
import { packDeck } from './live/deckFile';
import { useLiveDeck } from './hooks/useLiveDeck';
import SharedTextArea from './SharedTextArea';
import { exportAsPdf } from './pdfExport';
import FillPicker from './FillPicker';
import SlideCanvas from './SlideCanvas';
import SlideThumbnail from './SlideThumbnail';
import { renderElementPreview } from '@/lib/documentPreview';
import { useFileTitle } from '@/lib/pageTitle';
import PresenterView from './PresenterView';
import { LayoutPreview, ThemePreview } from './slideEditorPreviews';
import { useCommand, useKeyHandler } from '@neutrino/commands';
import styles from './page.module.css';
import { useAccessRevocation } from '@/hooks/useAccessRevocation';

// ── Constants ─────────────────────────────────────────────────────────────────

const FONT_SIZES = [8, 10, 12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 48, 60, 72, 96];

// ── Re-exports ────────────────────────────────────────────────────────────────
export type { TextStyle, ElementAnimation, TextElement, ShapeElement, VideoElement, ImageElement, SheetEmbedElement, DiagramElement, SlideElement, SlideBackground, Slide, Theme, SlideMaster, SlidePresentation } from './slideEditorTypes';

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
  const toast = useToast();

  // Drive's picture of this deck is its first slide, drawn from the slide
  // rail's own thumbnail — the one place slide one is always on screen.
  const slideRailRef = useRef<HTMLDivElement | null>(null);
  const live = useLiveDeck(slideId, async () => {
    const thumb = slideRailRef.current?.querySelector<HTMLElement>(
      `[data-slide-index="0"] .${styles.thumbnailPreview}`,
    );
    return thumb ? renderElementPreview(thumb) : null;
  });
  const {
    status, meta, presentation, presentationRef, apply: updatePresentation,
    title, setTitle, saveTitle, isTemplate, save, saveState, remoteUsers, showsSlide, canEdit,
    undo, redo, canUndo, canRedo,
  } = live;
  useFileTitle(title);

  // By id, not by place: somebody else may add a slide before it, or move it.
  const [selectedSlideId, setSelectedSlideId] = useState<string | null>(null);
  const [selectedElementId, setSelectedElementId] = useState<string | null>(null);
  const [editingElementId, setEditingElementId] = useState<string | null>(null);
  const [editingInitialText, setEditingInitialText] = useState<string | null>(null);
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

  const exportRef = useRef<HTMLDivElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const dragSrcId = useRef<string | null>(null);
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

  async function handleBack() {
    saveTitle();
    // Never rejects, whatever the save did.
    await save();
    // Leaving would lose what is neither saved nor kept on this device.
    if (live.guard.inConflict() || live.hasUnsaved()) return;
    queryClient.invalidateQueries({ queryKey: ['slides'] });
    exitEditor();
  }

  /** Menu / Ctrl+S: skip the autosave debounce and write the deck now. */
  const handleManualSave = useCallback(() => { void save(); }, [save]);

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
    const deck = presentationRef.current;
    const copyTitle = `${title || 'Untitled presentation'} (copy)`;
    const copy = await slidesApi.createSlide({ title: copyTitle });
    const dek = await mintFileKey(currentUser?.id, copy.id);
    const bytes = await packDeck(deck);
    await driveAutosaveEncryptedBytes(
      copy.id, bytes, withOoxmlExtension(copyTitle, 'slides'), dek,
    );
    queryClient.invalidateQueries({ queryKey: ['slides'] });
    router.push(`/slides/editor?id=${copy.id}`);
  }, [title, currentUser?.id, queryClient, router, toast, presentationRef]);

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
  }, [title, toast, presentationRef]);

  // Close dropdowns on outside click
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (exportRef.current && !exportRef.current.contains(e.target as Node)) setExportOpen(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  // ── The slide on screen ──────────────────────────────────────────────────
  const lastSlideIdxRef = useRef(0);
  const foundSlideIdx = presentation.slides.findIndex((s) => s.id === selectedSlideId);
  // Not there: it was deleted, here or elsewhere, and what took its place is shown.
  const selectedSlideIdx = foundSlideIdx >= 0
    ? foundSlideIdx : Math.min(lastSlideIdxRef.current, presentation.slides.length - 1);
  const currentSlide = presentation.slides[selectedSlideIdx];
  const currentSlideId = currentSlide.id;
  useEffect(() => {
    lastSlideIdxRef.current = selectedSlideIdx;
    setSelectedSlideId(currentSlideId);
    showsSlide(currentSlideId);
  }, [selectedSlideIdx, currentSlideId, showsSlide]);
  const selectSlideAt = (idx: number) => setSelectedSlideId(presentationRef.current.slides[idx]?.id ?? null);

  // To the slide the change was made from, so that what it did is seen.
  const stepHistory = (way: () => string | null) => {
    const on = way();
    if (on) setSelectedSlideId(on);
  };
  // In a text field the same keys undo the letters just typed, and the dispatcher leaves them to it.
  useCommand('slides.undo', () => stepHistory(undo));
  useCommand('slides.redo', () => stepHistory(redo));

  const elementKeysLive = !!selectedElementId && !editingElementId;
  useCommand('slides.element.delete', () => { if (selectedElementId) deleteElement(selectedElementId); }, { enabled: elementKeysLive });

  // Typing onto a selected text box starts editing it with that character.
  useKeyHandler((e) => {
    if (!selectedElementId) return;
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const selectedEl = currentSlide?.elements.find((el) => el.id === selectedElementId);
    if (selectedEl?.type === 'text' && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setEditingInitialText(e.key);
      setEditingElementId(selectedElementId);
    }
  }, { enabled: elementKeysLive });

  // ── Slide operations ─────────────────────────────────────────────────────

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
    const elements = layout.makeElements(presentation.theme, masterForNewText(presentation));
    updateCurrentSlide((s) => ({ ...s, elements }));
    setSelectedElementId(null);
    panels.open('layout');
  }

  const currentIn = (slides: Slide[]) => slides.findIndex((s) => s.id === currentSlideId);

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
      slides.splice(currentIn(slides) + 1, 0, newSlide);
      return { ...p, slides };
    });
    setSelectedSlideId(newSlide.id);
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
      slides.splice(currentIn(slides) + 1, 0, copy);
      return { ...p, slides };
    });
    setSelectedSlideId(copy.id);
  }

  function deleteSlide() {
    if (presentation.slides.length <= 1) return;
    updatePresentation((p) => ({ ...p, slides: p.slides.filter((s) => s.id !== currentSlideId) }));
    selectSlideAt(Math.max(0, selectedSlideIdx - 1));
    setSelectedElementId(null);
  }

  function moveSlide(dir: -1 | 1) {
    updatePresentation((p) => {
      const slides = [...p.slides];
      const from = currentIn(slides);
      const to = from + dir;
      if (from < 0 || to < 0 || to >= slides.length) return p;
      [slides[from], slides[to]] = [slides[to], slides[from]];
      return { ...p, slides };
    });
  }

  // ── Drag-to-reorder ──────────────────────────────────────────────────────

  function handleSlideDragStart(e: React.DragEvent, id: string) {
    dragSrcId.current = id;
    e.dataTransfer.effectAllowed = 'move';
  }

  function handleSlideDragOver(e: React.DragEvent, idx: number) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragOverIdx(idx);
  }

  function handleSlideDrop(e: React.DragEvent, dropId: string) {
    e.preventDefault();
    const srcId = dragSrcId.current;
    dragSrcId.current = null;
    setDragOverIdx(null);
    if (srcId === null || srcId === dropId) return;
    updatePresentation((p) => {
      const slides = [...p.slides];
      const from = slides.findIndex((s) => s.id === srcId);
      const to = slides.findIndex((s) => s.id === dropId);
      if (from < 0 || to < 0) return p;
      const [removed] = slides.splice(from, 1);
      slides.splice(to, 0, removed);
      return { ...p, slides };
    });
    setSelectedSlideId(srcId);
    setSelectedElementId(null);
  }

  function handleSlideDragEnd() {
    dragSrcId.current = null;
    setDragOverIdx(null);
  }

  function updateCurrentSlide(updater: (s: Slide) => Slide, quietly = false) {
    updatePresentation((p) => {
      const slides = p.slides.map((s) => s.id === currentSlideId ? updater(s) : s);
      return { ...p, slides };
    }, quietly);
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

  /** An embedded sheet read its cells again, as it does whenever the slide is shown. */
  function handleEmbedCacheUpdate(elementId: string, rows: CellValue[][], fetchedAt: string) {
    const cachedData = JSON.stringify(rows);
    const element = currentSlide.elements.find((el) => el.id === elementId);
    // Looking at a slide is not an edit.
    if (element?.type !== 'sheetEmbed' || element.cachedData === cachedData) return;
    updateCurrentSlide((s) => ({
      ...s,
      elements: s.elements.map((el) => (
        el.id === elementId && el.type === 'sheetEmbed' ? { ...el, cachedData, cachedAt: fetchedAt } : el
      )),
    }), true);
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
      const { readPptx } = await import('@/lib/ooxml/pptx/read');
      const imported = await readPptx(await file.arrayBuffer());
      updatePresentation(() => imported);
      selectSlideAt(0);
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
    saveState === 'saving' ? 'Saving…' :
    saveState === 'unsaved' ? 'Unsaved changes' :
    saveState === 'device' ? 'Saved on this device' :
    'All changes saved';

  // The toolbar as tool groups (U10, lib/editorToolbars.ts), each drawing the dividers it always
  // drew — most only appear for the kind of element selected.
  const toolbarGroups: ToolDef[] = [
    {
      id: 'history',
      joined: true,
      render: () => (
        <>
          <ToolbarGroup>
            <ToolbarButton onClick={() => stepHistory(undo)} disabled={!canUndo} title="Undo"><Undo2 size={15} /></ToolbarButton>
            <ToolbarButton onClick={() => stepHistory(redo)} disabled={!canRedo} title="Redo"><Redo2 size={15} /></ToolbarButton>
          </ToolbarGroup>
          <ToolbarDivider />
        </>
      ),
    },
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

  if (status.state === 'loading') return <div style={{ padding: '2rem' }}>Loading presentation…</div>;

  if (status.state === 'error') {
    return (
      <div style={{ padding: '2rem', textAlign: 'center' }}>
        <p role="alert">{status.message}</p>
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
            <label htmlFor="slide-editor-background" className={styles.masterLabel}>Background</label>
            <div className={styles.masterRow}>
              <input id="slide-editor-background"
                type="color"
                className={styles.colorPicker}
                value={master.background}
                onChange={(e) => updateMaster((m) => ({ ...m, background: e.target.value }))}
              />
              <span className={styles.masterColorVal}>{master.background}</span>
            </div>
          </div>

          <div className={styles.masterSection}>
            <label htmlFor="slide-editor-title-style" className={styles.masterLabel}>Title Style</label>
            <div className={styles.masterRow}>
              <span className={styles.masterFieldLabel}>Size</span>
              <input id="slide-editor-title-style"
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
            <label htmlFor="slide-editor-body-style" className={styles.masterLabel}>Body Style</label>
            <div className={styles.masterRow}>
              <span className={styles.masterFieldLabel}>Size</span>
              <input id="slide-editor-body-style"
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
          canUndo={canUndo}
          canRedo={canRedo}
          onUndo={() => stepHistory(undo)}
          onRedo={() => stepHistory(redo)}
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
            readOnly={!canEdit}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={saveTitle}
            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            placeholder="Untitled presentation"
          />
          {isTemplate && <TemplateBadge app="slides" />}
        </div>

        <EditorSaveState
          state={saveState}
          className={`${styles.saveStatus} ${saveState === 'saving' ? styles.saveStatusSaving : ''}`}
          classic={saveStatusText}
        />

        <div className={styles.actions}>
          {isTemplate && slideId && (
            <UseTemplateButton
              app="slides"
              templateId={slideId}
              title={title}
              folderId={meta?.folderId ?? null}
              flush={save}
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
          folderId={meta?.folderId ?? null}
        />
      )}
      {showTemplateExport && (
        <SaveTemplateAsDialog
          app="slides"
          title={title}
          build={() => packDeck(presentationRef.current, 'template')}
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
                  dragOverIdx === idx && dragSrcId.current !== slide.id ? styles.slideThumbnailDropTarget : '',
                ].join(' ')}
                onClick={() => { setSelectedSlideId(slide.id); setSelectedElementId(null); }}
                onDragStart={(e) => handleSlideDragStart(e, slide.id)}
                onDragOver={(e) => handleSlideDragOver(e, idx)}
                onDrop={(e) => handleSlideDrop(e, slide.id)}
                onDragEnd={handleSlideDragEnd}
              >
                <span className={styles.slideThumbnailNum}>{idx + 1}</span>
                <SlideThumbnail slide={slide} />
                {remoteUsers.some(u => u.slideId === slide.id) && (
                  <div className={styles.slideUserAvatars}>
                    {remoteUsers.filter(u => u.slideId === slide.id).slice(0, 3).map(u => (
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
        <SharedTextArea
          key={currentSlide.id}
          className={styles.notesArea}
          placeholder="Add speaker notes for this slide…"
          spellCheck={spellCheck}
          value={currentSlide.notes}
          onEdit={(change) => updateCurrentSlide((s) => ({ ...s, notes: change(s.notes) }))}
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

      {showShareDialog && meta && (
        <ShareDialog
          resource={meta}
          resourceType="file"
          onClose={() => setShowShareDialog(false)}
        />
      )}

      <VersionConflictDialog
        guard={live.guard}
        noun="presentation"
        onSave={() => { void save(); }}
        onReload={() => discardUnsent(slideId)}
      />
    </div>
  );
}

