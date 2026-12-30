'use client';

import './remoteCursors.css';
import './caretFontSize.css';
import React, { startTransition, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { useEditorExit } from '@/lib/editorReturn';
import { useSpellCheck } from '@/hooks/useSpellCheck';
import { spellSuggestionsFor, useNspell } from '@/hooks/useNspell';
import { EditorDocIcon, EditorSaveState } from '@/components/editorChrome/EditorTitle';
import { useDocumentCounts } from './useDocumentCounts';
import { EditorShellActions } from '@/components/editorChrome/EditorShellActions';
import { useEncryptedDocumentContent } from '@/hooks/useEncryptedDocumentContent';
import { SheetEmbedExtension } from '@/lib/SheetEmbedExtension';
import { DiagramEmbedExtension } from '@/lib/extensions/DiagramEmbedExtension';
import { DrawingEmbedExtension } from '@/lib/extensions/DrawingEmbedExtension';
import { useRichPaste } from '@/hooks/useRichPaste';
import { embedSize, type CanvasClip } from '@/lib/canvasClipboard';
import { InsertDiagramDialog as InsertDiagramDocDialog } from './InsertDiagramDialog';
import { InsertImageDialog, type ImageSource } from '@/components/InsertImageDialog';
import { FootnoteExtension, getFootnoteItems, FootnoteRegistry } from '@/lib/extensions/FootnoteExtension';
import { CrossRefExtension } from '@/lib/extensions/CrossRefExtension';
import { CommentAnchorExtension, commentAnchorTexts } from '@/lib/extensions/CommentAnchorExtension';
import { TableOfContentsExtension } from '@/lib/extensions/TableOfContentsExtension';
import { SectionBreakExtension } from '@/lib/extensions/SectionBreakExtension';
import { ColumnLayoutExtension } from '@/lib/extensions/ColumnLayoutExtension';
import { FontSizeExtension } from '@/lib/extensions/FontSizeExtension';
import { CaretFontSizeExtension } from '@/lib/extensions/CaretFontSizeExtension';
// Advanced formatting extensions
import { Superscript, Subscript } from '@/lib/extensions/SubSuperExtension';
import { IndentExtension } from '@/lib/extensions/IndentExtension';
import { ListStyleExtension } from '@/lib/extensions/ListStyleExtension';
import { AdvancedTableCell } from '@/lib/extensions/AdvancedTableCellExtension';
import { AdvancedImage } from '@/lib/extensions/AdvancedImageExtension';
import { DriveImageExtension } from '@/lib/extensions/DriveImageExtension';
import { LoadGateExtension } from '@/lib/extensions/LoadGateExtension';
import { PaginationExtension, setPageMetrics } from '@/lib/extensions/PaginationExtension';
import { DocFieldExtension, setDocFieldContext } from '@/lib/extensions/DocFieldExtension';
import {
  emptyDocProperties,
  hasDocProperties,
  normalizeDocProperties,
  type DocProperties,
} from '@/lib/docFields';
import {
  pageSetupFromMeta,
  serializeContent,
  type LayoutMeta,
} from '@/lib/docBody';
import { driveImageRef, inlineDriveImagesInHtml, uploadAttachment } from '@/lib/driveImages';
import { normalizeImagesForPdf } from '@/lib/pdfImages';
import { useSheetPasteInterceptor, PasteChoiceDialog, type SheetEmbedAttrsShape, type CellValue } from '@neutrino/sheet-embed';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Paragraph from '@tiptap/extension-paragraph';
import Underline from '@tiptap/extension-underline';
import TextStyle from '@tiptap/extension-text-style';
import { Color } from '@tiptap/extension-color';
import FontFamily from '@tiptap/extension-font-family';
import TextAlign from '@tiptap/extension-text-align';
import Table from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableHeader from '@tiptap/extension-table-header';
import Link from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import CharacterCount from '@tiptap/extension-character-count';
import Highlight from '@tiptap/extension-highlight';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft, ChevronLeft, ChevronRight, FileText, Minimize2,
} from 'lucide-react';
import { PanelRail, ShareButton, Spinner, useToast, ZoomSlider, type RailPanel, type RailSide, type RailSpec } from '@neutrino/ui';
import { useRailState } from '@/lib/panelLayouts';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';
import {
  docsApi, driveReadBytes, driveAutosaveEncryptedBytes, driveCreateEncryptedVersionBytes,
  extractDocText,
  uploadDriveFile, mintFileKey, canEncryptFor, isMissingEncryptionKey,
  storageApi, filesystemApi, commentsApi, ApiClientError, DEFAULT_PAGE_SETUP,
  type PageSetup, type FileItem,
} from '@/lib/api';
import { indexOnSave } from '@/lib/searchIndexUpdate';
import { useContentVersionGuard } from '@/hooks/useContentVersionGuard';
import { ShareDialog } from '@/app/(apps)/drive/ShareDialog';
import { decryptFile } from '@neutrino/e2e-crypto';
import { measurePhase } from '@neutrino/utils';
import { aiApi } from '@neutrino/api-core';
import { useUser } from '@neutrino/auth';
import {
  officeAppForFile, withOoxmlExtension, stripOoxmlExtension, isTemplateFile,
  OFFICE_MIME, OOXML_TEMPLATE_MIME,
} from '@/lib/officeFormats';
import { setDocxPackageKind, type DocxPackageKind } from '@/lib/ooxml/docx/packageKind';
import { createDocFromTemplate, TemplateEncryptionUnavailableError } from '@/lib/docTemplates';
import { DocTemplatePickerModal } from '../DocTemplatePickerModal';
import { looksLikeOoxml, readNeutrinoModel } from '@/lib/ooxmlContainer';
import type { DocModel } from '@/lib/ooxml/docx/mapping';
import { Toolbar } from './Toolbar';
import { HamburgerMenu } from './MenuBar';
import { DocOutline } from './DocOutline';
import { WatermarkModal } from './WatermarkModal';
import { DocPropertiesModal } from './DocPropertiesModal';
import { InsertFieldDialog } from './InsertFieldDialog';
import { FieldSuggestionMenu } from './FieldSuggestionMenu';
import { ThemeModal, type DocTheme } from './ThemeModal';
// Advanced formatting modals
import { ParagraphStylesModal } from './ParagraphStylesModal';
import { ImagePropertiesModal } from './ImagePropertiesModal';
import { TableCellModal } from './TableCellModal';
// Heavy side panels — loaded on demand so they stay out of the initial editor bundle
import dynamic from 'next/dynamic';
const VersionHistoryPanel = dynamic(
  () => import('@/components/VersionHistoryPanel').then((m) => ({ default: m.VersionHistoryPanel })),
  { ssr: false }
);
const CommentsPanel = dynamic(
  () => import('@/components/CommentsPanel').then((m) => ({ default: m.CommentsPanel })),
  { ssr: false }
);
import { EditorContextMenu } from './EditorContextMenu';
import { isMacContextClick } from './macContextClick';
// Editing tools — find/replace, grammar check, AI writing (feature gap #3)
import { FindReplaceExtension } from '@/lib/extensions/FindReplaceExtension';
import { GrammarCheckExtension, getGrammarIssueAt } from '@/lib/extensions/GrammarCheckExtension';
import { SpellCheckExtension } from '@/lib/extensions/SpellCheckExtension';
import { DECORATION_WINDOW_META } from '@/lib/extensions/incrementalDecorations';
import { FindReplaceBar } from './FindReplaceBar';
import { AiPanel, type AiOperation } from './AiPanel';
import { ChangeToneDialog, type ToneValues } from './ChangeToneDialog';
import { SaveAsDialog, type SaveAsOptions } from '@/components/SaveAsDialog';
import { GitCompare, History, ListTree, MessageSquare, Sparkles } from 'lucide-react';
import styles from './page.module.css';
// Feature gap #4 — Real-time presence / cursor awareness
import { usePresence } from '@/hooks/usePresence';
import { RemoteCursorsExtension } from '@/lib/extensions/RemoteCursorsExtension';
import Collaboration from '@tiptap/extension-collaboration';
import * as Y from 'yjs';
// Feature gap #5 — Track changes / suggesting mode
import { TrackChangesExtension, isSuggestingMode } from '@/lib/extensions/TrackChangesExtension';
import { TrackChangesBar } from './TrackChangesBar';
// Feature gap #6 — Version compare
import { DocComparePanel } from './DocComparePanel';
import type { FileVersionItem } from '@neutrino/api-drive';
import { HorizontalRuler, VerticalRuler } from './Ruler';
import { useAccessRevocation } from '@/hooks/useAccessRevocation';
// Headers & footers — per-page bands with first-page / odd / even variants.
import { HeaderFooterLayer, type HeaderFooterFocus, type HeaderFooterLayerHandle } from './HeaderFooterLayer';
import { HeaderFooterToolbar } from './HeaderFooterToolbar';
import { docFirstPageSignature, renderDocFirstPage } from './docPreview';
import { useDocumentPreview } from '@/hooks/useDocumentPreview';
import {
  FIELDS,
  clearBand,
  defaultHeaderFooterConfig,
  hasAnyContent,
  hasBandContent,
  legacyFieldsFor,
  migrateLegacyHeaderFooter,
  normalizeHeaderFooterConfig,
  resolveFields,
  setSlot,
  variantForPage,
  type FieldContext,
  type FieldName,
  type HeaderFooterBand,
  type HeaderFooterConfig,
  type HeaderFooterSlots,
} from '@/lib/docHeaderFooter';
import { preferences, usePreference } from '@neutrino/preferences';
import { useCommand, useCommands, useDismiss } from '@neutrino/commands';

// ── Paper sizes ───────────────────────────────────────────────────────────
// Dimensions in inches; rendered at 96 dpi for screen display.

const PAPER_SIZES: Record<PageSetup['pageSize'], { w: number; h: number }> = {
  letter:    { w: 8.5,   h: 11 },
  a4:        { w: 8.27,  h: 11.69 },
  legal:     { w: 8.5,   h: 14 },
  a3:        { w: 11.69, h: 16.54 },
  a5:        { w: 5.83,  h: 8.27 },
  tabloid:   { w: 11,    h: 17 },
  executive: { w: 7.25,  h: 10.5 },
};

const SCREEN_DPI = 96;

function pageDimensions(ps: PageSetup): { widthPx: number; heightPx: number } {
  const size = PAPER_SIZES[ps.pageSize] ?? PAPER_SIZES.letter;
  const wPx = size.w * SCREEN_DPI;
  const hPx = size.h * SCREEN_DPI;
  return ps.orientation === 'landscape'
    ? { widthPx: hPx, heightPx: wPx }
    : { widthPx: wPx, heightPx: hPx };
}

// 0.5 in gap between pages (rendered via backgroundImage on the page div, behind text)
const PAGE_GAP_PX = 48;


// ── Print ──────────────────────────────────────────────────────────────────

function printDoc(title: string, html: string, ps: PageSetup) {
  const pw = window.open('', '_blank');
  if (!pw) return;

  const pageSizeMap: Record<string, string> = {
    letter: 'letter', a4: 'A4', legal: 'legal',
    a3: 'A3', a5: 'A5', tabloid: 'tabloid', executive: '7.25in 10.5in',
  };
  const cssSize = `${pageSizeMap[ps.pageSize] ?? 'letter'} ${ps.orientation}`;
  // Margins stored as pt; keep them in pt for @page
  const m = `${ps.marginTop}pt ${ps.marginRight}pt ${ps.marginBottom}pt ${ps.marginLeft}pt`;

  pw.document.write(`<!DOCTYPE html><html><head>
<meta charset="UTF-8"><title>${title}</title>
<style>
@page { size: ${cssSize}; margin: ${m}; }
* { box-sizing: border-box; }
body { margin: 0; font-family: Arial, sans-serif; font-size: 11pt; color: #000; }
h1 { font-size: 20pt; margin: 0 0 12pt; }
h2 { font-size: 16pt; margin: 0 0 10pt; }
h3 { font-size: 13pt; margin: 0 0 8pt; }
h4, h5, h6 { font-size: 11pt; margin: 0 0 8pt; }
p { margin: 0 0 8pt; line-height: 1.5; }
table { border-collapse: collapse; width: 100%; margin: 8pt 0; }
td, th { border: 1px solid #ccc; padding: 4pt 8pt; }
th { background: #f0f0f0; font-weight: bold; }
img { max-width: 100%; }
code { font-family: monospace; background: #f5f5f5; padding: 1pt 4pt; border-radius: 2pt; }
pre { background: #f5f5f5; padding: 8pt; margin: 8pt 0; font-family: monospace; white-space: pre-wrap; }
blockquote { margin: 8pt 0 8pt 24pt; border-left: 3px solid #ccc; padding-left: 12pt; color: #555; }
ul, ol { margin: 0 0 8pt; padding-left: 24pt; }
a { color: #1a73e8; }
strong { font-weight: bold; }
em { font-style: italic; }
u { text-decoration: underline; }
s { text-decoration: line-through; }
mark { background: #fff176; }
hr { border: none; border-top: 1px solid #ccc; margin: 12pt 0; }
</style></head><body>${html}</body></html>`);
  pw.document.close();
  pw.focus();
  setTimeout(() => { pw.print(); pw.close(); }, 300);
}

// ── DOCX / PDF export helpers ──────────────────────────────────────────────

function downloadBlob(blob: Blob, filename: string) {
  console.log('[downloadBlob] starting download', { filename, blobSize: blob.size, blobType: blob.type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Delay revoke so the browser has time to start the download
  setTimeout(() => URL.revokeObjectURL(url), 100);
  console.log('[downloadBlob] click dispatched');
}

// Strip block-level inline margin/padding/line-height so pdfmake's own
// default styles control spacing (inline values from the editor or pasted
// content can otherwise produce enormous inter-paragraph gaps).
function cleanBlockMargins(html: string): string {
  const div = document.createElement('div');
  div.innerHTML = html;
  div.querySelectorAll('p, h1, h2, h3, h4, h5, h6, blockquote, pre').forEach(el => {
    const e = el as HTMLElement;
    ['margin-top', 'margin-bottom', 'padding-top', 'padding-bottom', 'line-height']
      .forEach(p => e.style.removeProperty(p));
  });
  return div.innerHTML;
}

// html-to-pdfmake emits { font: 'Inherit' } for elements with font-family: inherit;
// strip those so pdfmake falls back to the defaultStyle font.
function stripInheritFont(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripInheritFont);
  if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (obj.font === 'Inherit') delete obj.font;
    for (const key of Object.keys(obj)) obj[key] = stripInheritFont(obj[key]);
  }
  return node;
}

/**
 * The header or footer band for one PDF page, as pdfmake content.
 *
 * pdfmake resolves `header`/`footer` per page and hands in the page number and
 * the final page count, which is the whole reason the export can honour the
 * variants at all: the browser's own print pipeline cannot vary content by page
 * parity, and `{{pages}}` is not knowable until the document has been laid out.
 */
function pdfBand(
  slots: HeaderFooterSlots,
  ctx: FieldContext,
  margin: [number, number, number, number],
): object | undefined {
  if (!hasBandContent(slots)) return undefined;
  return {
    margin,
    fontSize: 9,
    color: '#5f6368',
    columns: (['left', 'center', 'right'] as const).map(slot => ({
      text: resolveFields(slots[slot], ctx),
      alignment: slot,
      width: '*',
    })),
  };
}

async function buildPdfBlob(
  html: string,
  ps: PageSetup,
  opts?: Pick<SaveAsOptions, 'password' | 'allowPrinting' | 'allowCopying' | 'allowModifying'>,
  bands?: { config: HeaderFooterConfig; title: string; properties: DocProperties },
): Promise<Blob> {
  console.log('[buildPdfBlob] start — html length:', html.length, 'pageSetup:', ps);
  const pdfMake = (await import('pdfmake/build/pdfmake')).default;
  const pdfFonts = (await import('pdfmake/build/vfs_fonts')).default;
  const { default: htmlToPdfmake } = await import('html-to-pdfmake');
  console.log('[buildPdfBlob] imports loaded');

  // pdfmake type stubs predate the vfs/fonts API shape — cast to reach runtime props.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pm = pdfMake as any;
  pm.vfs = pdfFonts;
  pm.fonts = {
    Roboto: {
      normal: 'Roboto-Regular.ttf',
      bold: 'Roboto-Medium.ttf',
      italics: 'Roboto-Italic.ttf',
      bolditalics: 'Roboto-MediumItalic.ttf',
    },
  };

  const pageSizeMap: Record<string, string | [number, number]> = {
    letter: 'LETTER', a4: 'A4', legal: 'LEGAL',
    a3: 'A3', a5: 'A5', tabloid: 'TABLOID', executive: [522, 756],
  };

  const rawContent = htmlToPdfmake(cleanBlockMargins(html), { window });
  const content = stripInheritFont(rawContent) as Parameters<typeof pdfMake.createPdf>[0]['content'];

  type DocDef = Parameters<typeof pdfMake.createPdf>[0];
  const docDef: DocDef = {
    content,
    defaultStyle: { font: 'Roboto' },
    pageSize: pageSizeMap[ps.pageSize] ?? 'LETTER',
    pageOrientation: ps.orientation as 'portrait' | 'landscape',
    pageMargins: [ps.marginLeft, ps.marginTop, ps.marginRight, ps.marginBottom],
  };

  if (bands) {
    const ctxFor = (page: number, pages: number): FieldContext => ({
      page, pages, title: bands.title, properties: bands.properties,
    });
    docDef.header = (page: number, pages: number) =>
      pdfBand(
        bands.config.variants[variantForPage(page, bands.config)].header,
        ctxFor(page, pages),
        [ps.marginLeft, bands.config.headerMargin, ps.marginRight, 0],
      ) as never;
    docDef.footer = (page: number, pages: number) =>
      pdfBand(
        bands.config.variants[variantForPage(page, bands.config)].footer,
        ctxFor(page, pages),
        [ps.marginLeft, 0, ps.marginRight, bands.config.footerMargin],
      ) as never;
  }

  if (opts?.password) {
    (docDef as Record<string, unknown>).userPassword = opts.password;
    (docDef as Record<string, unknown>).permissions = {
      printing: opts.allowPrinting ? 'highResolution' : false,
      copying: opts.allowCopying,
      modifying: opts.allowModifying,
      annotating: true,
      fillingForms: true,
      contentAccessibility: true,
      documentAssembly: false,
    };
  }

  // pdfmake 0.3.x changed getBlob() from callback-based (0.2.x) to Promise-based.
  // The type stubs still declare the old callback signature, so cast through any.
  console.log('[buildPdfBlob] calling pdfMake.createPdf');
  let blob: Blob;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    blob = await (pdfMake as any).createPdf(docDef).getBlob();
  } catch (err) {
    // pdfmake reports an image it cannot embed as a raw "Unknown image format"
    // out of its PDF writer, which says nothing about what to do next.
    const message = err instanceof Error ? err.message : String(err);
    if (/Unknown image format|Invalid image/i.test(message)) {
      throw new Error(
        'This document contains an image that could not be added to the PDF. ' +
        'Remove or replace it, or export as HTML or Word instead.',
      );
    }
    throw err;
  }
  console.log('[buildPdfBlob] getBlob resolved', { size: blob?.size });
  if (!blob) throw new Error('pdfmake returned no data.');
  return blob;
}

/**
 * The editor's model as `.docx` bytes.
 *
 * One writer for both destinations — the autosave that stores the document and
 * the Save As that exports it — because a document is *stored* as `.docx` now
 * (issue #127), so an export that produced anything different would mean two
 * writers to keep in step and a downloaded copy that did not match the stored
 * one. `writeDocx` maps every construct the editor holds onto the OOXML element
 * that means it; see `lib/ooxml/docx/`.
 */
async function buildDocxBytes(
  model: DocModel,
  title: string,
): Promise<Uint8Array> {
  const { writeDocxOffThread } = await import('@/lib/ooxml/docx/writeOffThread');
  const { collectImageBytes } = await import('@/lib/ooxml/docx/images');
  return writeDocxOffThread(model, { title, images: await collectImageBytes(model) });
}

function buildHtmlBlob(title: string, html: string): Blob {
  const full = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${title}</title></head><body>${html}</body></html>`;
  return new Blob([full], { type: 'text/html' });
}

// ── Page setup modal ────────────────────────────────────────────────────────

interface PageSetupModalProps {
  pageSetup: PageSetup;
  onSave: (ps: PageSetup) => void;
  onClose: () => void;
}

function PageSetupModal({ pageSetup, onSave, onClose }: PageSetupModalProps) {
  const [ps, setPs] = useState<PageSetup>(pageSetup);
  // Margin inputs are in inches (3 decimal places); stored as pt in PageSetup.
  const [topIn, setTopIn]       = useState((pageSetup.marginTop    / 72).toFixed(3));
  const [bottomIn, setBottomIn] = useState((pageSetup.marginBottom / 72).toFixed(3));
  const [leftIn, setLeftIn]     = useState((pageSetup.marginLeft   / 72).toFixed(3));
  const [rightIn, setRightIn]   = useState((pageSetup.marginRight  / 72).toFixed(3));

  function inchToPt(s: string): number {
    const n = parseFloat(s);
    return isNaN(n) || n < 0 ? 0 : n * 72;
  }

  return (
    <div className={styles.modalOverlay} onClick={onClose}>
      <div className={styles.modal} onClick={e => e.stopPropagation()}>
        <div className={styles.modalTitle}>Page setup</div>

        <div className={styles.formRow}>
          <label className={styles.formLabel}>Page size</label>
          <select className={styles.formSelect} value={ps.pageSize}
            onChange={e => setPs(p => ({ ...p, pageSize: e.target.value as PageSetup['pageSize'] }))}>
            <option value="letter">{'Letter (8.5" × 11")'}</option>
            <option value="a4">{'A4 (8.27" × 11.69")'}</option>
            <option value="legal">{'Legal (8.5" × 14")'}</option>
            <option value="a3">{'A3 (11.69" × 16.54")'}</option>
            <option value="a5">{'A5 (5.83" × 8.27")'}</option>
            <option value="tabloid">{'Tabloid (11" × 17")'}</option>
            <option value="executive">{'Executive (7.25" × 10.5")'}</option>
          </select>
        </div>

        <div className={styles.formRow}>
          <label className={styles.formLabel}>Orientation</label>
          <select className={styles.formSelect} value={ps.orientation}
            onChange={e => setPs(p => ({ ...p, orientation: e.target.value as PageSetup['orientation'] }))}>
            <option value="portrait">Portrait</option>
            <option value="landscape">Landscape</option>
          </select>
        </div>

        <div className={styles.formRow}>
          <label className={styles.formLabel}>Top margin (in)</label>
          <input className={styles.formInput} type="number" step="0.001" min="0"
            value={topIn} onChange={e => setTopIn(e.target.value)} />
        </div>
        <div className={styles.formRow}>
          <label className={styles.formLabel}>Bottom margin (in)</label>
          <input className={styles.formInput} type="number" step="0.001" min="0"
            value={bottomIn} onChange={e => setBottomIn(e.target.value)} />
        </div>
        <div className={styles.formRow}>
          <label className={styles.formLabel}>Left margin (in)</label>
          <input className={styles.formInput} type="number" step="0.001" min="0"
            value={leftIn} onChange={e => setLeftIn(e.target.value)} />
        </div>
        <div className={styles.formRow}>
          <label className={styles.formLabel}>Right margin (in)</label>
          <input className={styles.formInput} type="number" step="0.001" min="0"
            value={rightIn} onChange={e => setRightIn(e.target.value)} />
        </div>

        <div className={styles.modalActions}>
          <button className={styles.exportBtn} onClick={onClose}>Cancel</button>
          <button className={styles.exportBtn}
            style={{ background: 'var(--palette-sky-51)', color: 'white', border: 'none' }}
            onClick={() => {
              onSave({
                ...ps,
                marginTop:    inchToPt(topIn),
                marginBottom: inchToPt(bottomIn),
                marginLeft:   inchToPt(leftIn),
                marginRight:  inchToPt(rightIn),
              });
              onClose();
            }}>
            Apply
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Custom paragraph with line-height / paragraph-spacing support ────────────

const LineParagraph = Paragraph.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      lineHeight: {
        default: null,
        renderHTML: (attrs: Record<string, unknown>) => attrs.lineHeight ? { style: `line-height: ${attrs.lineHeight}` } : {},
        parseHTML: (el: HTMLElement) => el.style.lineHeight || null,
      },
      spaceBefore: {
        default: null,
        renderHTML: (attrs: Record<string, unknown>) => attrs.spaceBefore ? { style: `margin-top: ${attrs.spaceBefore}pt` } : {},
        parseHTML: (el: HTMLElement) => el.style.marginTop ? parseFloat(el.style.marginTop) : null,
      },
      spaceAfter: {
        default: null,
        renderHTML: (attrs: Record<string, unknown>) => attrs.spaceAfter ? { style: `margin-bottom: ${attrs.spaceAfter}pt` } : {},
        parseHTML: (el: HTMLElement) => el.style.marginBottom ? parseFloat(el.style.marginBottom) : null,
      },
    };
  },
});

// ── Main editor ──────────────────────────────────────────────────────────────

const AUTO_SAVE_DELAY_MS = 2000;
/** What a save answers when it was asked for before the document's body was in (issue #265). */
const SKIPPED_SAVE = Symbol('skipped-save');

/**
 * How long typing has to pause before the editor's React tree re-renders to pick up what an edit
 * changed (the footnote list, the outline, the toolbar). Every transaction used to re-render all of
 * it, and with the caret in a long document every React commit also walks the whole editable DOM
 * to save and restore the selection — together the larger part of a keystroke. A transaction that
 * only moves the selection still re-renders straight after it paints, so the toolbar follows the
 * caret.
 */
const RERENDER_AFTER_TYPING_MS = 300;

/** Docs' panels and the rails they start in — today's places: the outline left, the rest right. */
const DOC_SIDES: RailSide[] = ['left', 'right'];
const DOC_PANEL_SPEC: RailSpec = {
  sides: DOC_SIDES,
  panels: [
    { id: 'outline', side: 'left' },
    { id: 'comments', side: 'right' },
    { id: 'history', side: 'right' },
    { id: 'compare', side: 'right' },
    { id: 'ai', side: 'right' },
  ],
};
const DOC_PANELS_OPEN: Partial<Record<RailSide, string>> = { left: 'outline' };

export function DocEditor() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const exitEditor = useEditorExit();
  const currentUser = useUser();
  const docId = searchParams.get('id') ?? '';
  useAccessRevocation(docId);

  // Stable Y.Doc for this editing session — shared between Collaboration extension and usePresence
  const [ydoc] = useState(() => new Y.Doc());
  const queryClient = useQueryClient();
  const { spellCheck } = useSpellCheck();
  const nspell = useNspell();

  const { dekRef, dekResolved, isNewEncryption, awaitDek } =
    useEncryptedDocumentContent({ id: docId, filename: 'doc.json' });
  const toast = useToast();

  const [title, setTitle] = useState('');
  const [pageSetup, setPageSetup] = useState<PageSetup>(DEFAULT_PAGE_SETUP);
  const [saveStatus, setSaveStatus] = useState<'saved' | 'saving' | 'unsaved'>('saved');
  const [showPageSetup, setShowPageSetup] = useState(false);
  const [showShareDialog, setShowShareDialog] = useState(false);
  const [showSaveAs, setShowSaveAs] = useState(false);
  const [saveAsFormat, setSaveAsFormat] = useState('pdf');
  const pendingExportHtmlRef = useRef('');
  // Outline on the left; comments, history, compare and AI on the right — always tabs, opened
  // and collapsed through the rail (see lib/panelLayouts.ts).
  const panels = useRailState('docs-editor', DOC_PANEL_SPEC, DOC_PANELS_OPEN);
  const [commentInitialText, setCommentInitialText] = useState('');
  // Comments pinned to text (CommentAnchorExtension): the text a new comment will be pinned to,
  // and the comment selected in the text or the panel.
  const [commentAnchorQuote, setCommentAnchorQuote] = useState<string | null>(null);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  // The editor is built once, so its click handler reaches the current state through a ref.
  const selectCommentFromTextRef = useRef<(id: string | null) => void>(() => {});

  // ── Layout & structure state ──
  const [headerFooter, setHeaderFooter] = useState<HeaderFooterConfig>(defaultHeaderFooterConfig);
  const [watermarkText, setWatermarkText] = useState('');
  const [bgColor, setBgColor] = useState('');
  const [docTheme, setDocTheme] = useState<DocTheme>('default');
  // ── Field codes ──
  const [docProperties, setDocProperties] = useState<DocProperties>(emptyDocProperties);
  const [showDocProperties, setShowDocProperties] = useState(false);
  const [showInsertField, setShowInsertField] = useState(false);
  // A view setting, not a document one: it shows every field as its code
  // without touching what any individual field is set to.
  const [showFieldCodes, setShowFieldCodes] = useState(false);
  // Header/footer edit mode: the document toolbar is replaced by the band
  // toolbar, the bands become editable and the body text is dimmed out of the
  // way. `headerFooterFocus` is the field the caret is in — what the toolbar
  // inserts into and which variant it names.
  const [headerFooterEditing, setHeaderFooterEditing] = useState(false);
  const [headerFooterFocus, setHeaderFooterFocus] = useState<HeaderFooterFocus>({
    page: 1, band: 'header', slot: 'left',
  });
  const headerFooterLayerRef = useRef<HeaderFooterLayerHandle>(null);
  const [showWatermarkModal, setShowWatermarkModal] = useState(false);
  const [showThemeModal, setShowThemeModal] = useState(false);
  // Bumped when the editor changes (see RERENDER_AFTER_TYPING_MS), to re-render what reads its state
  const [editorVersion, setEditorVersion] = useState(0);
  const rerenderTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rerenderFrame = useRef(0);
  const scheduleRerender = useCallback((docChanged: boolean) => {
    const fire = () => {
      rerenderTimer.current = null;
      rerenderFrame.current = 0;
      setEditorVersion(v => v + 1);
    };
    if (rerenderTimer.current) clearTimeout(rerenderTimer.current);
    if (docChanged) {
      if (rerenderFrame.current) cancelAnimationFrame(rerenderFrame.current);
      rerenderFrame.current = 0;
      rerenderTimer.current = setTimeout(fire, RERENDER_AFTER_TYPING_MS);
    } else if (!rerenderFrame.current) {
      // A timeout set from a frame callback runs after that frame has painted.
      rerenderFrame.current = requestAnimationFrame(() => { rerenderTimer.current = setTimeout(fire, 0); });
    }
  }, []);
  useEffect(() => () => {
    if (rerenderTimer.current) clearTimeout(rerenderTimer.current);
    if (rerenderFrame.current) cancelAnimationFrame(rerenderFrame.current);
  }, []);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; wordFrom?: number; wordTo?: number; isOnImage?: boolean } | null>(null);
  const [spellWord, setSpellWord] = useState<string | undefined>(undefined);
  const [spellWordRange, setSpellWordRange] = useState<{ from: number; to: number } | null>(null);
  const [spellSuggestions, setSpellSuggestions] = useState<string[] | undefined>(undefined);
  // ── Advanced formatting state ──
  const [showStylesPalette, setShowStylesPalette] = useState(false);
  const [showImageProps, setShowImageProps] = useState(false);
  const [showTableCellModal, setShowTableCellModal] = useState(false);

  // ── Editing tools state ──
  const [showFindReplace, setShowFindReplace] = useState(false);
  const [grammarEnabled, setGrammarEnabled] = useState(false);
  const [grammarIssue, setGrammarIssue] = useState<{
    message: string; suggestion?: string; category?: string; from: number; to: number;
  } | null>(null);
  // AI writing panel state
  const [aiOperation, setAiOperation] = useState<AiOperation>('suggestions');
  const [aiResult, setAiResult] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [showChangeTone, setShowChangeTone] = useState(false);
  const aiInsertTextRef = useRef('');
  // Whether the current grammar-fix AI result has an auto-applicable replacement.
  // Advisory-only results (passive voice, long sentences) set this to false.
  const grammarAiCanInsertRef = useRef(true);
  // Stores the document range of the grammar issue being fixed by AI so
  // handleAiInsert knows exactly where to replace when the user accepts.
  const grammarAiRangeRef = useRef<{ from: number; to: number } | null>(null);

  // ── Presence state ──
  const [authToken, setAuthToken] = useState<string | null>(null);
  useEffect(() => {
    const stored = localStorage.getItem('access_token');
    console.log('[presence] authToken from localStorage:', stored ? 'found' : 'missing');
    setAuthToken(stored);
  }, []);

  // ── Track changes state ──
  const [suggestingMode, setSuggestingMode] = useState(false);

  // ── Compare state ──
  const [compareVersion, setCompareVersion] = useState<FileVersionItem | null>(null);

  // ── Distraction-free / focus mode ──────────────────────────────────────────
  const [distractionFree, setDistractionFree] = useState(false);

  // ── Diagram embed ──────────────────────────────────────────────────────────
  const [showInsertDiagram, setShowInsertDiagram] = useState(false);
  // Which tab the shared image picker opens on — the toolbar has both a generic
  // "Insert image" button and an "Upload local image" one.
  const [insertImageSource, setInsertImageSource] = useState<ImageSource | null>(null);

  // ── Rulers, zoom & single page mode ───────────────────────────────────────
  const [showRulers, setShowRulers] = useState(true);
  const [singlePageMode, setSinglePageMode] = useState(false);
  // Off by default: a paragraph kept whole never strands a line by itself at a
  // page break. Persisted like the other user preferences, so the choice
  // survives a reload and reaches the other tabs.
  // Whether a paragraph may be broken across a page boundary instead of moving
  // to the next page whole — the synced `docs.splitParagraphs` preference.
  const [splitParagraphs] = usePreference('docs.splitParagraphs');
  const [currentPage, setCurrentPage] = useState(1);
  // How many pages the content covers, reported by PaginationExtension after it
  // measures the blocks. Deliberately not derived from the sheet's rendered
  // height: the sheet is `min-height`ed to this many pages, so measuring it
  // measures our own answer back and a count that ever goes up can never come
  // back down — issue #136, where a new document opened on two pages and turning
  // it landscape made three.
  const [contentPages, setContentPages] = useState(1);
  const [pageScrollHeight, setPageScrollHeight] = useState(0);
  const [zoomLevel, setZoomLevel] = useState(100);
  const editorScrollRef = useRef<HTMLDivElement>(null);
  const sideRulerColRef = useRef<HTMLDivElement>(null);

  const importInputRef = useRef<HTMLInputElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const autoSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingContent = useRef<string | null>(null);
  /**
   * Whether the document's own body is in the editor yet (issue #265). Until it
   * is, the editor is the empty placeholder paragraph it mounts with: it is not
   * editable, and nothing is saved, because a save then writes that placeholder
   * — or whatever was typed into it — over the stored file. Set once, by the
   * effect that applies the stored content (or finds the collab room already
   * holding it).
   */
  const [bodyReady, setBodyReady] = useState(false);
  const bodyReadyRef = useRef(false);
  /** The server says this person may follow the document but not change it (`usePresence`). */
  const readOnlyRef = useRef(false);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const pageResizeObsRef = useRef<ResizeObserver | null>(null);
  // Drive's picture of this document: page one, redrawn when page one changes.
  // The page size and the signature are filled in once the layout is known.
  const pageSizeRef = useRef({ widthPx: 0, heightPx: 0 });
  const pageSignatureRef = useRef<() => string | null>(() => null);
  const preview = useDocumentPreview(docId, {
    render: async () => {
      const page = pageRef.current;
      const { widthPx, heightPx } = pageSizeRef.current;
      return page && widthPx ? renderDocFirstPage(page, widthPx, heightPx) : null;
    },
  });
  const initialSaveDoneRef = useRef(false);
  // True once the content query has read a body the server holds in the clear —
  // the default content `POST /api/v1/drive/files` seeds at creation, which the
  // sealing save below replaces with ciphertext. A ref, not state: setting
  // state from inside a query function re-renders mid-fetch and sets a second
  // fetch going. `contentUpdatedAt` is the reactive signal instead — it moves on
  // every completed read, including the second one on a reload, which returns
  // the same text as the first (that read runs while the vault is still locked)
  // and so changes nothing else the effect could depend on.
  // Stable ref to latest layout metadata — read inside the useEditor onUpdate
  // closure so we always serialise the most recent values without needing to
  // re-create the editor.
  const layoutMetaRef = useRef<LayoutMeta>({
    headerFooter: defaultHeaderFooterConfig(),
    headerText: '', footerText: '', showPageNumbers: false,
    watermarkText: '', bgColor: '', docTheme: 'default',
    properties: emptyDocProperties(),
    pageSetup: DEFAULT_PAGE_SETUP,
  });
  // Stable ref for the title so the onUpdate closure can include it in each
  // autosave without re-creating the editor. Page setup needs no ref of its
  // own: it rides in `layoutMetaRef` with the rest of the layout metadata.
  const titleRef = useRef<string>('');
  /**
   * The body as the server last had it — read from the stored file, or written
   * by this editor's last save — in `doc.toJSON()` form. The body load fires an
   * editor update like any edit (the collab room syncing in the stored text is a
   * `y-sync$` transaction), and without this every open saved the document
   * unchanged: a new server revision and edit time for nothing, which in turn
   * made the next page load re-upload the whole search index.
   */
  const persistedBodyRef = useRef<string | null>(null);

  // Rejects a save that would overwrite a revision written elsewhere since this
  // document was loaded. See `useContentVersionGuard`.
  const versionGuard = useContentVersionGuard();
  /** The version of the stored file `officeContent` was read from. */
  const loadedVersionRef = useRef<number | undefined>(undefined);
  /** The newest version of the file the editor's own copy holds (`usePresence`'s `fileVersion`). */
  const heldVersionRef = useRef<number | undefined>(undefined);

  // A document is a `.docx`, so the Drive file's own metadata is what
  // identifies it. This used to ask `docsApi.getDoc` first and read its 404 as
  // "not bespoke JSON, therefore OOXML"; no document was ever stored in that
  // format and it is gone, so there is one query and no probe.
  //
  // `refetchOnWindowFocus`/`refetchOnReconnect` are off on every query in this
  // component (issue #141): nothing here wants a background refetch, since the
  // document is loaded once and from then on it is the collab room and the
  // autosave that keep it current.
  const {
    data: officeFileMeta,
    isLoading: officeFallbackLoading,
    isError: officeFallbackIsError,
  } = useQuery({
    queryKey: ['doc-file', docId],
    // `getFileInfo`, not `getFileMetadata`: the metadata endpoint looks the file
    // up under the caller's own id, so it 404s for everyone the file was shared
    // with — and since #127 that is the only thing standing between a shared
    // document and its reader. `/info` resolves the file for anyone with a role
    // on it, which is why it is the endpoint the editors open with.
    queryFn: () => storageApi.getFileInfo(docId),
    enabled: !!docId,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const officeApp = officeFileMeta
    ? officeAppForFile(officeFileMeta.mimeType ?? '', officeFileMeta.name)
    : null;
  const officeMode = officeApp === 'docs';
  // A `.dotx` (issue #128) is edited exactly like a document; what differs is
  // that every save has to keep it a template — its name, and the content type
  // its package declares — or the first autosave quietly turns it into a
  // document that Word then refuses to open under a `.dotx` name.
  const isTemplate = !!officeFileMeta
    && isTemplateFile(officeFileMeta.mimeType ?? '', officeFileMeta.name);
  const isTemplateRef = useRef(false);
  isTemplateRef.current = isTemplate;

  // Seed the stale-write guard from the revision this load saw.
  useEffect(() => {
    versionGuard.observe(officeFileMeta?.contentVersion);
  }, [officeFileMeta?.contentVersion, versionGuard]);
  // Genuinely missing: the metadata 404d, or it resolved to something that
  // isn't a `.docx` this editor can open.
  const docNotFound = officeFallbackIsError || (!!officeFileMeta && officeApp !== 'docs');

  const officeModeRef = useRef(false);
  useEffect(() => { officeModeRef.current = officeMode; }, [officeMode]);

  const isFetchingDoc = officeFallbackLoading;
  // Latches once the document has been resolved — as a `.docx` or as genuinely
  // missing. The gate at the foot of this component replaces the
  // entire editor with a spinner, so it has to mean "nothing has loaded yet"
  // rather than "a request is in flight": every later fetch of these queries
  // happens with a document already open, and unmounting it would throw away the
  // scroll position, the caret and the measured page layout to show a spinner
  // over an answer we already have. The refetch flags above stop the two ways
  // that used to happen; this stops the rest of them (issue #141).
  const docSettledRef = useRef(false);
  if (!isFetchingDoc && (officeFileMeta || officeFallbackIsError)) {
    docSettledRef.current = true;
  }
  const isLoading = isFetchingDoc && !docSettledRef.current;

  // ── OOXML save mutations (issues #43, #127) ─────────────────────────────
  // Every autosave/version-save tick re-serializes the editor into real DOCX
  // bytes and writes them to the SAME Drive file id using the binary-safe
  // *Bytes transport — never the string-based helpers above, which would
  // corrupt binary content.
  //
  // The bytes are the whole document: `writeDocx` maps page setup, headers,
  // footers, footnotes, columns, watermarks, fields, cross-references and
  // tracked changes onto the OOXML elements that mean them, and `readDocx`
  // reads them all back. The `neutrino/model.json` sidecar this used to pack
  // alongside — a full second copy of the document, needed while the writer was
  // a lossy projection — is gone; only what OOXML genuinely cannot express (the
  // embeds, Drive image references, the theme name) still rides along, in the
  // custom XML part Word preserves. Documents saved before this still carry the
  // sidecar and the load path still prefers it, so their first save here is
  // what migrates them.
  //
  // Those bytes are then encrypted, like every other write. They used not to
  // be, on the grounds that "downloading the raw file must open in real Word"
  // (issue #43, criterion 3) — but Drive's download decrypts client-side
  // (`downloadAndDecryptFile`), so what reaches the user's disk is the same
  // uncorrupted OOXML either way. What the plaintext write actually bought was
  // a .docx sitting readable in object storage, which is issue #95.
  const buildDocxPackage = useCallback(async (kind?: DocxPackageKind): Promise<Uint8Array> => {
    const ed = editorRef.current;
    if (!ed) throw new Error('editor-not-ready');
    const model: DocModel = {
      doc: ed.getJSON() as DocModel['doc'],
      meta: layoutMetaRef.current,
    };
    const bytes = await buildDocxBytes(model, titleRef.current);
    // The writer always produces a document; a template is the same package
    // with its main part declared differently. `kind` defaults to whatever
    // the open file is, so the autosave keeps a template a template.
    const target = kind ?? (isTemplateRef.current ? 'template' : 'document');
    return target === 'template' ? setDocxPackageKind(bytes, 'template') : bytes;
  }, []);

  const officeAutosaveMutation = useMutation({
    mutationFn: async () => {
      const ed = editorRef.current;
      if (!ed) throw new Error('editor-not-ready');
      // Before the stored body is in, the editor holds only its placeholder:
      // writing that would replace the document (issue #265). Every caller —
      // the timer, leaving the page, Back, Use template — comes through here.
      if (!bodyReadyRef.current) return SKIPPED_SAVE;
      const dek = await awaitDek();
      if (!dek) throw new Error('no-dek');
      const body = JSON.stringify(ed.getJSON());
      const bytes = await buildDocxPackage();
      const filename = officeFileMeta?.name
        ?? withOoxmlExtension(titleRef.current || 'document', 'docs', { template: isTemplateRef.current });
      const saved = await driveAutosaveEncryptedBytes(
        docId, bytes, filename, dek, versionGuard.check(),
      );
      // Search runs against a client-side index, so a document the editor never
      // announces is one the user cannot find. The JSON save path has always
      // done this; this is the path every new document takes now.
      indexOnSave(currentUser?.id, {
        id: docId,
        type: 'document',
        title: titleRef.current,
        content: ed.getText(),
      });
      persistedBodyRef.current = body;
      return saved;
    },
    onMutate: () => setSaveStatus('saving'),
    onSuccess: (saved) => {
      setSaveStatus('saved');
      if (saved === SKIPPED_SAVE) return;
      // Chain the guard: the next save asserts the revision this one produced.
      versionGuard.observe(saved?.contentVersion);
      heldVersionRef.current = saved?.contentVersion ?? heldVersionRef.current;
      queryClient.invalidateQueries({ queryKey: ['folder-contents'] });
      const signature = pageSignatureRef.current();
      if (signature !== null) preview.saved(signature, !!saved?.coverThumbnailUrl);
    },
    onError: (err) => {
      setSaveStatus('unsaved');
      if (isMissingEncryptionKey(err)) {
        toast.warning(ENCRYPTION_WARNING_MESSAGE);
        return;
      }
      if (versionGuard.handleError(err)) {
        toast.warning(
          'This document changed elsewhere since you opened it. Reload to get the ' +
            'latest version, or save again to keep your copy.',
        );
      }
    },
  });

  const officeVersionMutation = useMutation({
    mutationFn: async (label?: string) => {
      const ed = editorRef.current;
      if (!ed) throw new Error('editor-not-ready');
      // A version of the placeholder would be a version of nothing (issue #265).
      if (!bodyReadyRef.current) return SKIPPED_SAVE;
      const dek = await awaitDek();
      if (!dek) throw new Error('no-dek');
      const bytes = await buildDocxPackage();
      const filename = officeFileMeta?.name
        ?? withOoxmlExtension(titleRef.current || 'document', 'docs', { template: isTemplateRef.current });
      return driveCreateEncryptedVersionBytes(docId, bytes, filename, dek, label);
    },
    onMutate: () => setSaveStatus('saving'),
    onSuccess: (saved) => {
      setSaveStatus('saved');
      if (saved !== SKIPPED_SAVE) {
        versionGuard.observe(saved?.contentVersion);
        heldVersionRef.current = saved?.contentVersion ?? heldVersionRef.current;
      }
      queryClient.invalidateQueries({ queryKey: ['versions', docId] });
      queryClient.invalidateQueries({ queryKey: ['folder-contents'] });
    },
    onError: (err) => {
      setSaveStatus('unsaved');
      if (isMissingEncryptionKey(err)) toast.warning(ENCRYPTION_WARNING_MESSAGE);
    },
  });


  const officeAutosaveRef = useRef<() => void>(() => {});
  useEffect(() => {
    officeAutosaveRef.current = () => { officeAutosaveMutation.mutate(); };
  }, [officeAutosaveMutation]);

  const triggerSave = useCallback(
    (content: string, metadata?: { title?: string }) => {
      if (!isLocalWriterRef.current) return;
      // A `.docx` is written as a package — `officeAutosaveMutation` builds it
      // from the editor and `layoutMetaRef`, which every caller here has
      // already updated. `content` is still taken, because the callers that
      // have one have already serialised it and the signature is theirs.
      void content;
      void metadata;
      officeAutosaveRef.current();
    },
    []
  );

  // Sheet-embed paste interceptor — only active when the feature flag is on.
  // We keep a ref to the latest editor instance so the stable onEmbed callback
  // can always access the current editor without being re-created.
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);
  const { handlePaste: handleSheetPaste, dialogState: sheetPasteDialogState } = useSheetPasteInterceptor({
    onEmbed: useCallback(
      (attrs: SheetEmbedAttrsShape) => {
        const ed = editorRef.current;
        if (!ed) return;
        ed
          .chain()
          .focus()
          .insertContent({
            type: 'sheetEmbed',
            attrs: {
              spreadsheetId: attrs.spreadsheetId,
              sheetId: attrs.sheetId,
              namedRangeId: attrs.namedRangeId,
              cachedData: attrs.cachedData ? JSON.stringify(attrs.cachedData) : null,
              cachedAt: attrs.cachedAt,
              title: attrs.title ?? null,
            },
          })
          .run();
      },
      [],
    ),
    onPasteAsTable: useCallback(
      (_previewData: CellValue[][], html: string) => {
        const ed = editorRef.current;
        if (!ed) return;
        ed.chain().focus().insertContent(html).run();
      },
      [],
    ),
  });

  // Sheet selections, Diagrams/Drawing selections and lone pictures — decided synchronously in
  // the editor's own `handlePaste` below, which runs before ProseMirror inserts anything.
  const { handlePaste: handleRichPaste, dialog: canvasPasteDialog } = useRichPaste({
    sheetPaste: handleSheetPaste,
    onLiveCanvas: useCallback((clip: CanvasClip) => {
      const size = embedSize(clip, 640);
      const attrs = clip.kind === 'diagram'
        ? { type: 'diagramEmbed', attrs: { diagramId: clip.fileId, pageIndex: String(clip.pageIndex), title: clip.title, shapeIds: clip.shapeIds.join(','), width: String(size.width), height: String(size.height) } }
        : { type: 'drawingEmbed', attrs: { drawingId: clip.fileId, title: clip.title, selection: JSON.stringify(clip.selection), width: String(size.width), height: String(size.height) } };
      editorRef.current?.chain().focus().insertContent(attrs).run();
    }, []),
    // Stored as an encrypted attachment and inserted by reference, like an image from Insert image.
    onPicture: useCallback(async (file: File) => {
      const stored = await uploadAttachment(file);
      editorRef.current?.chain().focus().setImage({ src: driveImageRef(stored.id) }).run();
    }, []),
  });
  const richPasteRef = useRef(handleRichPaste);
  richPasteRef.current = handleRichPaste;

  const editor = useEditor({
    immediatelyRender: false,
    shouldRerenderOnTransaction: false,
    // Read-only until the stored body is applied (issue #265): what is typed
    // into the placeholder paragraph would otherwise stop the load and be saved
    // over the document. The effect after the load makes it editable.
    editable: false,
    extensions: [
      // Collaboration uses Y.Doc for undo/redo, so StarterKit's History must be off
      StarterKit.configure({ paragraph: false, history: false }),
      Collaboration.configure({ document: ydoc }),
      LineParagraph,
      Underline,
      TextStyle,
      Color,
      FontFamily,
      FontSizeExtension,
      CaretFontSizeExtension,
      Highlight.configure({ multicolor: true }),
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      Table.configure({ resizable: true }),
      TableRow,
      // The extended TableCell, which carries the extra formatting attrs.
      AdvancedTableCell,
      TableHeader,
      // The extended Image node — adds width, alignment and caption attrs.
      AdvancedImage.configure({ inline: true, allowBase64: true }),
      // Paints the real image over nodes whose src is a `neutrino-drive:` id.
      // `allowBase64` stays on above so documents written before references
      // (and pasted data URLs) still parse.
      DriveImageExtension,
      // Pushes any block that would straddle a page boundary onto the next
      // page, so nothing renders in the margins or the gap between sheets, and
      // reports how many pages that comes to.
      PaginationExtension.configure({ onPageCount: setContentPages }),
      // `{{title}}`, `{{page}}`, `{{author:My Self}}` — codes that stand for a
      // value resolved when they are drawn. Registered after pagination
      // because `{{page}}` is measured against the pages pagination decides.
      DocFieldExtension,
      Link.configure({ openOnClick: false }),
      // Nothing but the load itself changes the document before it is loaded (issue #265).
      LoadGateExtension.configure({ isReady: () => bodyReadyRef.current }),
      // Shown while read-only too, so the empty page says it is loading rather than looking blank.
      Placeholder.configure({
        placeholder: () => (bodyReadyRef.current ? 'Start typing…' : 'Loading document…'),
        showOnlyWhenEditable: false,
      }),
      CharacterCount,
      SheetEmbedExtension,
      DiagramEmbedExtension,
      DrawingEmbedExtension,
      // Layout & structure extensions
      FootnoteExtension,
      CrossRefExtension,
      CommentAnchorExtension.configure({ onSelect: (id) => selectCommentFromTextRef.current(id) }),
      TableOfContentsExtension,
      SectionBreakExtension,
      ColumnLayoutExtension,
      // Advanced formatting extensions
      Superscript,
      Subscript,
      IndentExtension,
      ListStyleExtension,
      // Client-side spell checking via nspell (replaces browser spellcheck attribute)
      SpellCheckExtension,
      // Editing tools — find/replace and grammar check (feature gap #3)
      FindReplaceExtension,
      GrammarCheckExtension,
      RemoteCursorsExtension,
      // Track changes / suggesting mode (feature gap #5)
      TrackChangesExtension,
    ],
    editorProps: {
      attributes: { class: 'ProseMirror', spellcheck: 'false' },
      handlePaste: (_view, event) => {
        if (!richPasteRef.current(event)) return false;
        event.preventDefault();
        return true;
      },
      handleDOMEvents: {
        // On a Mac, Ctrl-click is a right-click, but it arrives as a left-button mousedown, which
        // ProseMirror takes as a click that places the cursor and the browser as the start of a
        // click-selection that collapses on mouseup — so the selection the context menu is about
        // was gone. Returning true stops ProseMirror, and preventDefault the browser; neither
        // stops the contextmenu event, so it behaves as a real right-click (button 2) does.
        mousedown: (_view, event) => {
          if (!isMacContextClick(event)) return false;
          event.preventDefault();
          return true;
        },
      },
    },
    onTransaction: ({ transaction }) => {
      // Spell-check moving its window as the page scrolls changes nothing the React tree shows.
      if (transaction.getMeta(DECORATION_WINDOW_META)) return;
      scheduleRerender(transaction.docChanged);
    },
    onUpdate: ({ editor }) => {
      // Before the stored body is in, nothing that changes the editor is the
      // user's edit of this document (issue #265). Read-only stops typing, but
      // a toolbar command still dispatches — and marking that dirty would make
      // the load below skip the stored body as "unsaved changes". What the
      // collab room syncs in lands in the Y.Doc, which the load checks itself.
      if (!bodyReadyRef.current) return;
      // Following along: what changes here is other people's work, and theirs to save.
      if (readOnlyRef.current) return;
      // Only marked dirty here; the document is serialised when the save runs, not per keystroke.
      pendingContent.current = '';
      // A transition: the first edit flipping the status would otherwise re-render the whole editor
      // inside that keystroke, before it paints.
      startTransition(() => setSaveStatus('unsaved'));
      if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = setTimeout(() => {
        if (officeModeRef.current) {
          // Checked when the save is due rather than on the update: the collab
          // room can sync the body in before the stored file has been read.
          if (persistedBodyRef.current === JSON.stringify(editor.getJSON())) {
            setSaveStatus('saved');
            return;
          }
          officeAutosaveRef.current();
        } else {
          // The stable ref gives fresh metadata without re-creating the editor when it changes.
          const content = serializeContent(editor.getJSON(), layoutMetaRef.current);
          pendingContent.current = content;
          triggerSave(content, { title: titleRef.current });
        }
      }, AUTO_SAVE_DELAY_MS);
    },
  });

  // Keep editorRef in sync so the stable onEmbed callback can access the editor.
  (editorRef as React.MutableRefObject<typeof editor>).current = editor;

  // ── Presence / cursor awareness + Yjs doc sync (feature gap #4) ─────────────
  const { remoteUsers, syncReady, isLocalWriter, readOnly } = usePresence({
    docId,
    userName: currentUser?.name ?? 'Anonymous',
    authToken,
    editor,
    // The collab room is keyed on the Drive file id alone (`src/docs/collab/`
    // never reads a `docs` row), so it does not care which format the document
    // is stored in. Presence used to be skipped for `.docx` files back when
    // those were only ever uploads (issue #43); leaving it that way now would
    // mean no document created from this point on could be co-edited.
    enabled: !!docId,
    ydoc,
    fileVersion: heldVersionRef,
    onReplaced: () => toast.warning('This document was changed somewhere else, so live editing has stopped. Reload to get the latest version.'),
  });

  // Stable ref so save callbacks always read the latest writer status without
  // needing to re-create them (avoids stale closure issues with debounce timers).
  const isLocalWriterRef = useRef(true);
  isLocalWriterRef.current = isLocalWriter;
  readOnlyRef.current = readOnly;

  // When we're not the writer, find which remote user holds the write lock so
  // we can highlight their avatar with a ring.
  const remoteWriterClientId = !isLocalWriter && remoteUsers.length > 0
    ? remoteUsers.reduce((min, u) => {
        const minJoin = min.joinedAt ?? 0;
        const uJoin = u.joinedAt ?? 0;
        if (uJoin === minJoin) return u.clientId < min.clientId ? u : min;
        return uJoin < minJoin ? u : min;
      }).clientId
    : null;

  // Push remote cursor positions into the RemoteCursorsExtension plugin
  useEffect(() => {
    if (!editor) return;
    editor.commands.updateRemoteCursors(remoteUsers);
  }, [editor, remoteUsers]);

  // ── Track changes — keep React state in sync with plugin state ────────────
  useEffect(() => {
    if (!editor) return;
    const update = () => {
      setSuggestingMode(isSuggestingMode(editor.state));
    };
    editor.on('transaction', update);
    return () => { editor.off('transaction', update); };
  }, [editor]);

  // Sync spell-check state into the SpellCheckExtension plugin. This runs
  // whenever the user preference or the nspell handle changes (nspell loads lazily).
  useEffect(() => {
    if (!editor) return;
    editor.commands.updateSpellCheck({ enabled: spellCheck, nspell });
  }, [editor, spellCheck, nspell]);

  // Keep layoutMetaRef in sync with state so the stable onUpdate closure has
  // fresh values without re-creating the editor.
  useEffect(() => {
    layoutMetaRef.current = {
      headerFooter, ...legacyFieldsFor(headerFooter), watermarkText, bgColor, docTheme,
      properties: docProperties, pageSetup,
    };
  }, [headerFooter, watermarkText, bgColor, docTheme, docProperties, pageSetup]);

  useEffect(() => { titleRef.current = title; }, [title]);

  // ── Title + content load (issue #43) ────────────────────────────────────
  useEffect(() => {
    if (officeMode && officeFileMeta) setTitle(stripOoxmlExtension(officeFileMeta.name));
  }, [officeMode, officeFileMeta]);

  // Download the raw .docx bytes and parse them. This is intentionally NOT
  // gated on `editor` being ready — parsing is independent of the tiptap
  // instance's lifecycle; only *applying* the result waits on it.
  /**
   * Put a stored layout block on screen — page setup, header/footer bands,
   * watermark, background, theme and document properties.
   *
   * Shared by both storage formats: `_meta` rides in the stored body of a
   * bespoke-JSON document, and a `.docx` carries the same fields as real OOXML
   * for `readDocx` to reassemble (issue #127). `null` means the document
   * carries none — a body written before `_meta` existed — and lays out to the
   * defaults.
   */
  const applyLayoutMeta = useCallback((m: Partial<LayoutMeta> | null) => {
    if (!m) {
      setPageSetup(DEFAULT_PAGE_SETUP);
      return;
    }
    // Documents written before the header/footer variants existed carry
    // only the two flat strings; migrate them rather than dropping them.
    setHeaderFooter(
      m.headerFooter
        ? normalizeHeaderFooterConfig(m.headerFooter)
        : migrateLegacyHeaderFooter(
            m.headerText ?? '',
            m.footerText ?? '',
            m.showPageNumbers ?? false,
          ),
    );
    setWatermarkText(m.watermarkText ?? '');
    setBgColor(m.bgColor ?? '');
    setDocTheme(m.docTheme ?? 'default');
    setDocProperties(normalizeDocProperties(m.properties));
    setPageSetup(pageSetupFromMeta(m));
  }, []);

  /**
   * Whether the stored `.docx` has been read, and whether the read that ran had
   * a key.
   *
   * One read per document, except for the one case where the first read could
   * not have worked: the unlock gate is an overlay, so this editor mounts while
   * the vault is still locked, `dekResolved` goes true with nothing resolved,
   * and the read that follows sees ciphertext it cannot open. The re-resolution
   * that the unlock triggers flips `dekResolved` again with the key in hand by
   * then, and that run has to be let through — otherwise the document opens for
   * good with no `_meta`, which is where its page setup lives.
   */
  const officeReadRef = useRef({ started: false, hadKey: false });
  /**
   * What the stored `.docx` turned out to hold.
   *
   * `doc` is the document model — either parsed out of the Word document by
   * `readDocx`, which is the case for every `.docx` whatever wrote it, or read
   * from the `neutrino/model.json` sidecar for a document last saved before
   * that parser existed. `empty` is a document created here and not yet saved:
   * the record exists with no body, because a `.docx` is a zip the server
   * cannot build.
   */
  const [officeContent, setOfficeContent] = useState<
    | { kind: 'doc'; doc: object; meta: Partial<LayoutMeta> | null }
    | { kind: 'empty' }
    | null
  >(null);

  /**
   * The stored .docx bytes, decrypted if they are ciphertext.
   *
   * `isNewEncryption` is the discriminator, not the presence of a DEK:
   * `useEncryptedDocumentContent` mints a key for a file that has none, so a
   * legacy plaintext upload also arrives here holding one. Decrypting those
   * bytes fails; reading a real ciphertext as a zip fails just as loudly.
   *
   * `null` is the third answer: ciphertext with no key to open it. The unlock
   * gate is an overlay, so this editor mounts while the vault is still locked
   * on every page load and `dekResolved` goes true with nothing resolved.
   * Those bytes are not the document and must not be read as one — the caller
   * waits for the key instead.
   */
  const readOfficeBytes = useCallback(async (): Promise<ArrayBuffer | null> => {
    // `driveReadBytes`, not `downloadFile`: a document created a moment ago has
    // no body yet, and that answers the download endpoint with 409
    // `NO_CONTENT`. It reads as the zero bytes the caller below already knows
    // how to open as a blank document.
    const bytes = await measurePhase('doc:fetch', () => driveReadBytes(docId));
    // No body is never ciphertext — decrypting it would fail and report a new
    // document as an unopenable one.
    if (bytes.byteLength === 0) return new ArrayBuffer(0);
    // `awaitDek`, not `dekRef.current`: the ref is empty while the key is still
    // being fetched, which is exactly when this runs.
    const dek = await awaitDek();
    if (!dek || isNewEncryption) {
      if (!dek && !looksLikeOoxml(bytes)) return null;
      return bytes.buffer as ArrayBuffer;
    }
    const plain = await measurePhase('doc:decrypt', async () => decryptFile(bytes, dek));
    return plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength) as ArrayBuffer;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId, isNewEncryption]);
  useEffect(() => {
    if (!officeMode || !officeFileMeta || !dekResolved) return;
    const haveKey = dekRef.current !== null;
    // Read once — unless the read that ran had no key and this run does. A key
    // that never arrives leaves `haveKey` false and this guard closed, so a
    // locked session reads the file once and then waits rather than spinning.
    const { started, hadKey } = officeReadRef.current;
    if (started && (hadKey || !haveKey)) return;
    officeReadRef.current = { started: true, hadKey: haveKey };
    // Known before the read, so if the file changes in between, this names the older version.
    loadedVersionRef.current = officeFileMeta.contentVersion;
    let cancelled = false;
    (async () => {
      try {
        // Office-mode saves are encrypted now, so the stored bytes are
        // ciphertext for any file that has a key ref. `isNewEncryption` is what
        // separates the two: it means the DEK was just minted for a file that
        // had none, so what is stored is still the plaintext .docx it was
        // uploaded as, and the first save is what encrypts it.
        const arrayBuffer = await readOfficeBytes();
        if (cancelled) return;
        // Ciphertext with no key: locked, not broken. Nothing is applied and
        // nothing is said — the unlock brings this effect back with a key, and
        // the guard above lets that run through.
        if (!arrayBuffer) return;
        if (arrayBuffer.byteLength === 0) {
          setOfficeContent({ kind: 'empty' });
          return;
        }
        // A document last saved before the OOXML writer was complete carries a
        // `neutrino/model.json` sidecar beside a Word document that was only a
        // projection of it. Parsing that Word document would lose everything
        // the projection dropped, so the sidecar still wins where it exists.
        // Nothing writes one any more, so this shrinks to nothing as documents
        // are reopened and saved.
        const legacy = await readNeutrinoModel(new Uint8Array(arrayBuffer), 'docs');
        if (cancelled) return;
        if (legacy) {
          const parsed = JSON.parse(legacy) as { doc?: object; _meta?: Partial<LayoutMeta> };
          const wrapped = Boolean(parsed?._meta);
          setOfficeContent({
            kind: 'doc',
            doc: (wrapped ? parsed.doc : parsed) as object,
            meta: wrapped ? (parsed._meta as Partial<LayoutMeta>) : null,
          });
          return;
        }
        const { readDocx } = await import('@/lib/ooxml/docx/read');
        // Unzipping the package and walking `document.xml` is the phase that
        // grows with the document; `C1`'s numbers are only actionable when it
        // is separable from the fetch and the decrypt before it.
        const model = await measurePhase('doc:parse', () =>
          readDocx(new Uint8Array(arrayBuffer)),
        );
        if (cancelled) return;
        setOfficeContent({ kind: 'doc', doc: model.doc, meta: model.meta });
      } catch {
        if (!cancelled) toast.error('Failed to open this file for editing');
      }
    })();
    return () => { cancelled = true; };
  // toast is intentionally omitted — the mocked useToast() in tests (and
  // potentially real usage) returns a new object identity on every render,
  // which would otherwise cancel this one-shot load on every unrelated
  // re-render via the cleanup function above.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [officeMode, officeFileMeta, docId, dekResolved]);

  const officeContentAppliedRef = useRef(false);
  useEffect(() => {
    if (!officeMode || !editor || officeContent === null || officeContentAppliedRef.current) return;
    // Wait for the collab room, exactly as the JSON body load below does. The
    // room holds the body of any document that has been edited before, and
    // writing the stored copy in on top of it would duplicate the whole
    // document.
    if (!syncReady) return;
    officeContentAppliedRef.current = true;
    // Whichever way this ends — the stored body written in, the collab room
    // already holding it, or a new empty document — the editor now holds the
    // document, so it may be edited and saved. Set before the empty case's
    // save below, which would otherwise be refused.
    bodyReadyRef.current = true;
    setBodyReady(true);

    // Layout metadata rides on the stored file, never in the Y.Doc, so it is
    // applied whether or not the body load below happens.
    applyLayoutMeta(officeContent.kind === 'doc' ? officeContent.meta : null);

    if (officeContent.kind === 'doc') {
      try {
        // Through the schema, so defaults are filled in exactly as the editor's own copy has them.
        persistedBodyRef.current = JSON.stringify(editor.schema.nodeFromJSON(officeContent.doc).toJSON());
      } catch {
        persistedBodyRef.current = null;
      }
    }

    if (officeContent.kind === 'empty') {
      // Created here and never saved. The blank editor is already what it
      // should look like; this save is what turns the empty record into a real
      // package, and it has to happen now rather than on the first keystroke —
      // otherwise a document opened and closed again stays a zero-byte file.
      heldVersionRef.current = loadedVersionRef.current;
      officeAutosaveRef.current();
      return;
    }

    if (pendingContent.current !== null) return;
    if (ydoc.getXmlFragment('default').length > 0) {
      console.log('[collab] Y.Doc has content from server — skipping stored body load');
      return;
    }
    heldVersionRef.current = loadedVersionRef.current;
    editor.commands.setContent(officeContent.doc, false);
  // applyLayoutMeta is stable; officeAutosaveRef and pendingContent are refs.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [officeMode, editor, officeContent, syncReady, ydoc]);

  // The editor mounts read-only (issue #265); this opens it once the body is in, for someone who
  // may edit. For anyone else it stays shut: the server would drop their changes (#381).
  // `setEditable` redraws, which also swaps the placeholder's loading text.
  useEffect(() => {
    const editable = bodyReady && !readOnly;
    if (!editor || editor.isEditable === editable) return;
    editor.setEditable(editable, false);
  }, [editor, bodyReady, readOnly]);

  // `_meta` is applied once per document — the first stored content we see for
  // it wins. A later refetch must not reapply it, or a stale response would put
  // the server's older margins back over a change just made on screen.
  const metaAppliedRef = useRef(false);
  useEffect(() => {
    metaAppliedRef.current = false;
  }, [docId]);


  useEffect(() => {
    const flush = () => {
      if (pendingContent.current === null) return;
      if (!isLocalWriterRef.current) return;
      if (autoSaveTimer.current) {
        clearTimeout(autoSaveTimer.current);
        autoSaveTimer.current = null;
      }
      pendingContent.current = null;
      officeAutosaveRef.current();
    };
    const onVisibilityChange = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', flush);
      flush();
    };
  // docId is stable for the component lifetime; all others are refs
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // When nspell finishes loading while the context menu is open, compute suggestions.
  useEffect(() => {
    if (!nspell || !spellWord || spellSuggestions !== undefined) return;
    let current = true;
    void spellSuggestionsFor(nspell, spellWord, 5).then(list => { if (current) setSpellSuggestions(list); });
    return () => { current = false; };
  }, [nspell, spellWord, spellSuggestions]);

  const handleTitleBlur = () => {
    if (!title.trim()) return;
    // There is no `docs` row to PATCH — a `.docx` is renamed through the
    // generic Drive call (the same one FileContextMenu's rename action uses).
    // The extension goes back on: the title is what the user typed, and the
    // file still has to land on disk as a Word document.
    const name = withOoxmlExtension(title, 'docs', { template: isTemplate });
    if (name === officeFileMeta?.name) return;
    filesystemApi.updateFile(docId, { name }).catch(() => toast.error('Failed to rename file'));
  };

  const handleBack = useCallback(async () => {
    if (autoSaveTimer.current) {
      clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = null;
    }
    if (pendingContent.current !== null && isLocalWriterRef.current) {
      const content = pendingContent.current;
      pendingContent.current = null;
      await officeAutosaveMutation.mutateAsync();
    }
    queryClient.invalidateQueries({ queryKey: ['docs'] });
    exitEditor();
  }, [officeAutosaveMutation, queryClient, exitEditor]);

  const handleManualSave = useCallback(() => {
    if (!editor || !isLocalWriterRef.current) return;
    if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
    officeVersionMutation.mutate(undefined);
  }, [editor, officeVersionMutation]);

  // Sync grammar-enabled state into the GrammarCheckExtension plugin
  useEffect(() => {
    if (!editor) return;
    editor.commands.setGrammarEnabled(grammarEnabled);
  }, [grammarEnabled, editor]);

  // In the capture phase, so each runs before the contenteditable sees the key.
  useCommands({
    'docs.focusMode': () => setDistractionFree(v => !v),
    'docs.find': () => setShowFindReplace(true),
    'docs.save': () => handleManualSave(),
    'docs.clearFormatting': () => { editor?.chain().focus().clearNodes().unsetAllMarks().run(); },
  }, { phase: 'capture' });

  // Stopped as well, so the contenteditable does not act on the chord before the link prompt opens
  // (macOS Chrome took the old Ctrl+K as "delete to end of line").
  useCommand('docs.insertLink', () => {
    if (!editor) return;
    const { anchor, head } = editor.state.selection;
    const selFrom = Math.min(anchor, head);
    const selTo = Math.max(anchor, head);
    const existing = editor.getAttributes('link').href as string | undefined;
    const url = window.prompt('Enter URL:', existing ?? 'https://');
    if (url === null) return;
    if (url === '') {
      editor.chain().focus().setTextSelection({ from: selFrom, to: selTo }).extendMarkRange('link').unsetLink().run();
    } else {
      editor.chain().focus().setTextSelection({ from: selFrom, to: selTo }).setLink({ href: url }).run();
    }
  }, { phase: 'capture', stopPropagation: true });

  useDismiss(() => setDistractionFree(false), distractionFree);

  const handleNewDoc = useCallback(async () => {
    const newDoc = await docsApi.createDoc({ title: 'Untitled document' });
    router.push(`/docs/editor?id=${newDoc.id}`);
  }, [router]);

  const [showTemplatePicker, setShowTemplatePicker] = useState(false);
  const [usingTemplate, setUsingTemplate] = useState(false);

  /**
   * "Use template", from a template that is open. The copy is made from the
   * *stored* package, so anything still waiting on the autosave timer is
   * written first — otherwise the new document would miss the last few seconds
   * of edits the user can see on screen.
   */
  const handleUseThisTemplate = useCallback(async () => {
    if (usingTemplate) return;
    setUsingTemplate(true);
    try {
      if (autoSaveTimer.current) {
        clearTimeout(autoSaveTimer.current);
        autoSaveTimer.current = null;
      }
      if (pendingContent.current !== null && isLocalWriterRef.current) {
        pendingContent.current = null;
        await officeAutosaveMutation.mutateAsync();
      }
      const id = await createDocFromTemplate({
        userId: currentUser?.id,
        templateId: docId,
        title: titleRef.current || 'Untitled document',
        folderId: officeFileMeta?.folderId ?? null,
      });
      router.push(`/docs/editor?id=${id}`);
    } catch (err) {
      if (err instanceof TemplateEncryptionUnavailableError) toast.warning(ENCRYPTION_WARNING_MESSAGE);
      else toast.error('Could not create a document from this template');
      setUsingTemplate(false);
    }
  // toast is omitted for the reason given on the office read effect above.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usingTemplate, officeAutosaveMutation, currentUser?.id, docId, officeFileMeta?.folderId, router]);

  const handleDuplicate = useCallback(async () => {
    if (!editor) return;
    // The copy is a new Drive row with no key of its own, so it needs one
    // minted before anything is written to it. This used to write the copy
    // unconditionally in the clear — every "Make a copy" produced a document
    // that could never be encrypted (issue #95). Checked before the document
    // is created so a locked vault leaves no empty copy behind.
    if (!(await canEncryptFor(currentUser?.id))) {
      toast.warning(ENCRYPTION_WARNING_MESSAGE);
      return;
    }
    const copyTitle = `${title} (copy)`;
    const newDoc = await docsApi.createDoc({ title: copyTitle });
    const dek = await mintFileKey(currentUser?.id, newDoc.id);
    // The copy is a `.docx` like its original, so it is written as a package —
    // the same bytes an autosave would write, under the new file's own name.
    // Always a document, even when the original is a template: the copy is
    // created as a `.docx`, and a package declaring itself a template under
    // that name is one Word refuses to open.
    const bytes = await buildDocxPackage('document');
    await driveCreateEncryptedVersionBytes(
      newDoc.id, bytes, withOoxmlExtension(copyTitle, 'docs'), dek,
    );
    router.push(`/docs/editor?id=${newDoc.id}`);
  }, [editor, title, router, currentUser?.id, toast, buildDocxPackage]);

  /**
   * Page setup is part of the document body now, so changing it is a content
   * write — there is no metadata call left to fall back on when the editor is
   * not up yet, and nothing to save into. Written through `layoutMetaRef`
   * synchronously for the same reason `commitHeaderFooter` does: the sync
   * effect has not run when a second change lands in the same tick.
   */
  const handlePageSetupSave = (ps: PageSetup) => {
    setPageSetup(ps);
    if (!editor) return;
    const meta: LayoutMeta = { ...layoutMetaRef.current, pageSetup: ps };
    layoutMetaRef.current = meta;
    const content = serializeContent(editor.getJSON(), meta);
    triggerSave(content, { title });
  };

  const handleInsertImage = useCallback(() => setInsertImageSource('drive'), []);

  // ── Advanced formatting handlers ───────────────────────────────────────────

  const handleInsertLocalImage = useCallback(() => setInsertImageSource('local'), []);

  const handleInsertLink = () => {
    const url = window.prompt('Enter URL:');
    if (url && editor) {
      editor.chain().focus().setLink({ href: url }).run();
    }
  };

  // ── Layout & structure handlers ────────────────────────────────────────────

  const handleInsertFootnote = useCallback(() => {
    if (!editor) return;
    // Generate a unique ID for this footnote
    const id = `fn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    // TODO: Replace with inline editor for richer UX
    const text = window.prompt('Enter footnote text:');
    if (text === null) return; // cancelled
    FootnoteRegistry.set(id, text ?? '');
    editor.chain().focus().insertContent({ type: 'footnote', attrs: { id } }).run();
  }, [editor]);

  const handleInsertCrossRef = useCallback(() => {
    if (!editor) return;
    const headingText = window.prompt('Enter the heading text to link to:');
    if (!headingText) return;
    // Find the heading node and apply the cross-ref mark to the current selection
    editor.chain().focus().setMark('crossRef', { headingText }).run();
  }, [editor]);

  // Click handler for cross-reference links — scrolls to the referenced heading
  const handleCrossRefClick = useCallback((e: React.MouseEvent) => {
    if (!editor) return;
    const target = (e.target as HTMLElement).closest('[data-cross-ref]') as HTMLElement | null;
    if (!target) return;
    e.preventDefault();
    const headingText = target.getAttribute('data-cross-ref');
    if (!headingText) return;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'heading' && node.textContent === headingText) {
        const domNode = editor.view.nodeDOM(pos);
        if (domNode instanceof HTMLElement) {
          domNode.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        return false;
      }
    });
  }, [editor]);

  /**
   * Apply a header/footer change and schedule the same debounced autosave a
   * keystroke in the body would. Typing in a band is editing the document, so
   * it has to persist on its own — nothing else marks the content dirty.
   */
  const commitHeaderFooter = useCallback((next: HeaderFooterConfig) => {
    setHeaderFooter(next);
    // Written through synchronously, not left to the sync effect: the toolbar
    // and the band inputs both read the current config back out of this ref to
    // build their next change, and an effect has not run yet when a second
    // change lands in the same tick.
    const meta: LayoutMeta = {
      ...layoutMetaRef.current, headerFooter: next, ...legacyFieldsFor(next),
    };
    layoutMetaRef.current = meta;
    if (!editor) return;
    const content = serializeContent(editor.getJSON(), meta);
    pendingContent.current = content;
    setSaveStatus('unsaved');
    if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
    autoSaveTimer.current = setTimeout(() => triggerSave(content, { title: titleRef.current }), AUTO_SAVE_DELAY_MS);
  }, [editor, triggerSave]);

  /** Open the bands for editing, with the caret in the one that was clicked. */
  const enterHeaderFooterEdit = useCallback((focus?: HeaderFooterFocus) => {
    const target = focus ?? { page: currentPage, band: 'header' as const, slot: 'left' as const };
    setHeaderFooterFocus(target);
    setHeaderFooterEditing(true);
    // Take the caret out of the body first: ProseMirror keeps handling keys
    // while it holds focus, and the band inputs are not part of the document.
    editor?.commands.blur();
    // The layer mounts its inputs in this render; ask for the focus afterwards.
    requestAnimationFrame(() => headerFooterLayerRef.current?.focusField(target));
  }, [editor, currentPage]);

  const exitHeaderFooterEdit = useCallback(() => {
    setHeaderFooterEditing(false);
    editor?.commands.focus();
  }, [editor]);

  const handleHeaderFooterSlotChange = useCallback(
    (variant: Parameters<typeof setSlot>[1], band: HeaderFooterBand, slot: Parameters<typeof setSlot>[3], value: string) => {
      commitHeaderFooter(setSlot(layoutMetaRef.current.headerFooter, variant, band, slot, value));
    },
    [commitHeaderFooter],
  );

  /**
   * Insert a field token at the caret of the band the toolbar is acting on.
   * The button suppressed its own focus, so the input still holds the caret and
   * its selection is where the token belongs.
   */
  const handleInsertHeaderFooterField = useCallback((field: FieldName) => {
    const input = headerFooterLayerRef.current?.activeInput();
    const token = FIELDS[field];
    const config = layoutMetaRef.current.headerFooter;
    const { page, band, slot } = headerFooterFocus;
    const variant = variantForPage(page, config);
    const current = config.variants[variant][band][slot];

    const at = input && input.selectionStart !== null ? input.selectionStart : current.length;
    const end = input && input.selectionEnd !== null ? input.selectionEnd : at;
    const next = current.slice(0, at) + token + current.slice(end);
    commitHeaderFooter(setSlot(config, variant, band, slot, next));

    if (input) {
      // Restore the caret after the token; React resets it to the end of the
      // value when a controlled input is re-rendered.
      const caret = at + token.length;
      requestAnimationFrame(() => {
        input.focus();
        input.setSelectionRange(caret, caret);
      });
    }
  }, [commitHeaderFooter, headerFooterFocus]);

  const handleClearHeaderFooterBand = useCallback(() => {
    const config = layoutMetaRef.current.headerFooter;
    const variant = variantForPage(headerFooterFocus.page, config);
    commitHeaderFooter(clearBand(config, variant, headerFooterFocus.band));
  }, [commitHeaderFooter, headerFooterFocus]);

  const handleHeaderFooterMargin = useCallback((band: HeaderFooterBand, px: number) => {
    const config = layoutMetaRef.current.headerFooter;
    commitHeaderFooter(
      band === 'header' ? { ...config, headerMargin: px } : { ...config, footerMargin: px },
    );
  }, [commitHeaderFooter]);

  const handleGoToBand = useCallback((band: HeaderFooterBand) => {
    headerFooterLayerRef.current?.focusField({ ...headerFooterFocus, band });
  }, [headerFooterFocus]);

  // Esc leaves the bands from anywhere in edit mode, including the toolbar.
  useDismiss(() => exitHeaderFooterEdit(), headerFooterEditing);

  const handleWatermarkSave = useCallback((wt: string, bg: string) => {
    setWatermarkText(wt);
    setBgColor(bg);
    if (editor) {
      const content = serializeContent(editor.getJSON(), {
        ...layoutMetaRef.current, watermarkText: wt, bgColor: bg,
      });
      pendingContent.current = content;
      setSaveStatus('unsaved');
      if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = setTimeout(() => triggerSave(content, { title: titleRef.current }), AUTO_SAVE_DELAY_MS);
    }
  }, [editor, triggerSave]);

  const handleThemeSave = useCallback((theme: DocTheme) => {
    setDocTheme(theme);
    if (editor) {
      const content = serializeContent(editor.getJSON(), {
        ...layoutMetaRef.current, docTheme: theme,
      });
      pendingContent.current = content;
      setSaveStatus('unsaved');
      if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = setTimeout(() => triggerSave(content, { title: titleRef.current }), AUTO_SAVE_DELAY_MS);
    }
  }, [editor, triggerSave]);

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();

    // Reset spell state for every new right-click.
    setSpellWord(undefined);
    setSpellWordRange(null);
    setSpellSuggestions(undefined);
    setGrammarIssue(null);

    if (
      spellCheck &&
      editor?.state.selection.empty
    ) {
      const view = editor.view;
      const pos = view.posAtCoords({ left: e.clientX, top: e.clientY });

      if (pos) {
        const docPos = pos.pos;
        const { doc: pmDoc } = editor.state;
        const resolvedPos = pmDoc.resolve(docPos);
        const textNode = resolvedPos.parent;

        if (textNode.isTextblock) {
          // Build the full text of the block and find the word boundary.
          let blockText = '';
          let offsetInBlock = 0;
          let accum = 0;
          // resolvedPos.parentOffset is the offset within the parent text block.
          const cursorOffset = resolvedPos.parentOffset;

          textNode.forEach((node) => {
            if (node.isText && node.text) {
              if (accum <= cursorOffset && cursorOffset <= accum + node.text.length) {
                offsetInBlock = accum;
              }
              blockText += node.text;
              accum += node.text.length;
            }
          });

          // Find word boundaries around the cursor position.
          const posInText = cursorOffset;
          // Walk backwards to find word start.
          let wordStart = posInText;
          while (wordStart > 0 && /\w/.test(blockText[wordStart - 1])) {
            wordStart--;
          }
          // Walk forwards to find word end.
          let wordEnd = posInText;
          while (wordEnd < blockText.length && /\w/.test(blockText[wordEnd])) {
            wordEnd++;
          }

          const word = blockText.slice(wordStart, wordEnd);

          if (word.length > 0) {
            // Calculate ProseMirror document positions for the word.
            // resolvedPos.start() gives the position before the first child of the block.
            const blockStart = resolvedPos.start();
            const pmWordFrom = blockStart + wordStart;
            const pmWordTo = blockStart + wordEnd;

            setSpellWord(word);
            setSpellWordRange({ from: pmWordFrom, to: pmWordTo });

            if (nspell) {
              // Dictionary already loaded; the answer may still come from the worker. A correctly
              // spelled word gets no suggestions.
              void spellSuggestionsFor(nspell, word).then(setSpellSuggestions);
            }
            // If nspell is null (still loading), spellSuggestions stays undefined
            // and the "Checking…" placeholder will be shown.
          }
        }
      }
    }

    // Detect grammar issue at cursor position when grammar check is enabled
    if (grammarEnabled && editor) {
      const view = editor.view;
      const pos = view.posAtCoords({ left: e.clientX, top: e.clientY });
      if (pos) {
        const issue = getGrammarIssueAt(editor.state.doc, pos.pos);
        if (issue) {
          setGrammarIssue({
            message: issue.message,
            suggestion: issue.suggestion,
            category: issue.category,
            from: issue.from,
            to: issue.to,
          });
        }
      }
    }

    // Detect if the right-click landed on an image node.
    let isOnImage = false;
    if (editor) {
      const coordPos = editor.view.posAtCoords({ left: e.clientX, top: e.clientY });
      if (coordPos) {
        const nodeAt = editor.state.doc.nodeAt(coordPos.pos);
        if (nodeAt?.type.name === 'image') {
          isOnImage = true;
        } else if (coordPos.pos > 0) {
          const nodeBefore = editor.state.doc.nodeAt(coordPos.pos - 1);
          isOnImage = nodeBefore?.type.name === 'image';
        }
      }
    }

    setContextMenu({ x: e.clientX, y: e.clientY, isOnImage });
  };

  // When nspell finishes loading while the context menu is open (spellWord is
  // set but spellSuggestions is still undefined), update the suggestions.
  useEffect(() => {
    if (!nspell || !spellWord || spellSuggestions !== undefined) return;
    let current = true;
    void spellSuggestionsFor(nspell, spellWord).then(list => { if (current) setSpellSuggestions(list); });
    return () => { current = false; };
  }, [nspell, spellWord, spellSuggestions]);

  const handleApplySuggestion = useCallback((replacement: string) => {
    if (!editor || !spellWordRange) return;
    editor
      .chain()
      .focus()
      .setTextSelection({ from: spellWordRange.from, to: spellWordRange.to })
      .insertContent(replacement)
      .run();
  }, [editor, spellWordRange]);

  const handleAddComment = (selectedText: string) => {
    const { from, to } = editor?.state.selection ?? { from: 0, to: 0 };
    if (editor?.isEditable && to > from) {
      // Pinned to the text: marked as pending while the comment is written, anchored once the
      // comment exists (onCommentCreated).
      editor.commands.setCommentAnchorView({ pending: { from, to } });
      setCommentAnchorQuote(selectedText || editor.state.doc.textBetween(from, to, ' '));
    } else {
      // Someone who can comment but not edit cannot add the anchor to the document, so the
      // comment quotes its text instead, as comments always did.
      setCommentInitialText(selectedText ? `"${selectedText}"\n\n` : '');
    }
    panels.open('comments');
  };

  const clearCommentAnchor = useCallback(() => {
    setCommentAnchorQuote(null);
    editor?.commands.setCommentAnchorView({ pending: null });
  }, [editor]);

  const onCommentCreated = useCallback((comment: { id: string }) => {
    if (!commentAnchorQuote || !editor) return;
    editor.commands.anchorPendingComment(comment.id);
    setCommentAnchorQuote(null);
    setActiveCommentId(comment.id);
  }, [commentAnchorQuote, editor]);

  const onCommentDeleted = useCallback((commentId: string) => {
    if (editor?.isEditable) editor.commands.removeCommentAnchor(commentId);
    setActiveCommentId((id) => (id === commentId ? null : id));
  }, [editor]);

  // Clicking commented text selects its comment, and shows it.
  selectCommentFromTextRef.current = (id) => {
    setActiveCommentId(id);
    if (id) panels.open('comments');
  };

  // Selecting a comment in the panel brings its text into view, if it is not already.
  const selectCommentFromPanel = useCallback((commentId: string) => {
    setActiveCommentId(commentId);
    const scroller = editorScrollRef.current;
    const anchor = editor?.view.dom.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(commentId)}"]`);
    if (!scroller || !anchor) return;
    // What can be seen is the editor's scroller clipped to the window: depending on the layout
    // the scroller or the page is what scrolls, and either way scrollIntoView moves the right one.
    const box = scroller.getBoundingClientRect();
    const top = Math.max(box.top, 0);
    const bottom = Math.min(box.bottom, window.innerHeight);
    const at = anchor.getBoundingClientRect();
    if (at.top < top || at.bottom > bottom) anchor.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [editor]);

  // The open comments are the ones whose text is marked. Shares the panel's query and cache, so
  // the markers show without the panel having been opened.
  const { data: openComments } = useQuery({
    queryKey: ['comments', docId, 'open'],
    queryFn: () => commentsApi.listComments(docId, 'open'),
    enabled: !!docId,
    staleTime: 10_000,
    refetchInterval: 30_000,
  });
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.commands.setCommentAnchorView({ openIds: new Set((openComments?.comments ?? []).map((c) => c.id)) });
  }, [editor, openComments]);
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.commands.setCommentAnchorView({ activeId: activeCommentId });
  }, [editor, activeCommentId]);
  const commentTexts = useMemo(
    () => (editor ? commentAnchorTexts(editor.state.doc) : new Map<string, string>()),
    // The document is a new object on every change; re-reading it per render is the point.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor, editor?.state.doc],
  );

  // ── AI writing handlers ────────────────────────────────────────────────────

  const runAiOperation = useCallback(async (
    op: AiOperation,
    toneValues?: ToneValues,
    grammarContext?: { message: string; issueText: string; suggestion?: string; category?: string },
  ) => {
    if (!editor) return;
    setAiOperation(op);
    panels.open('ai');
    setAiLoading(true);
    setAiError(null);
    setAiResult('');

    const { from, to, empty } = editor.state.selection;
    const selectedText = empty ? '' : editor.state.doc.textBetween(from, to, ' ');
    const fullText = editor.state.doc.textContent;

    try {
      let result = '';
      let customInsertText: string | null = null;

      if (op === 'grammar-fix' && grammarContext) {
        const { message, issueText, suggestion, category } = grammarContext;

        try {
          // The provider and key are the ones from Settings → AI Assistant; `aiApi` attaches
          // them, so nothing here has to carry them through.
          const aiFixed = (await aiApi.complete(
            `Grammar issue: ${message}\nText to fix: "${issueText}"`,
            {
              systemPrompt:
                'You are a precise grammar editor. When given a grammar issue and the problematic text, return ONLY the corrected version of that text. No explanation. No quotation marks. No extra words. Just the corrected text itself.',
            },
          )).trim();
          if (!aiFixed) throw new Error('Empty response from AI');

          result = `Issue: ${message}\n\nOriginal: "${issueText}"\nAI fix: "${aiFixed}"`;
          customInsertText = aiFixed;
          grammarAiCanInsertRef.current = true;
        } catch (aiErr) {
          // AI call failed — fall back to rule-based hint so the user still gets something.
          const errMsg = aiErr instanceof Error ? aiErr.message : 'AI unavailable';
          if (suggestion) {
            result = `Issue: ${message}\n\nOriginal: "${issueText}"\nRule-based fix: "${suggestion}"\n\n(AI error: ${errMsg})`;
            customInsertText = suggestion;
            grammarAiCanInsertRef.current = true;
          } else if (category === 'readability') {
            result = `Issue: ${message}\n\nThis sentence is too long to rewrite automatically. Consider:\n• Breaking at a conjunction (and, but, or, so)\n• Splitting into two complete sentences\n• Removing parenthetical clauses\n\n(AI error: ${errMsg})`;
            customInsertText = '';
            grammarAiCanInsertRef.current = false;
          } else {
            result = `Issue: ${message}\n\n"${issueText}"\n\nAI error: ${errMsg}. Please review and correct manually.`;
            customInsertText = '';
            grammarAiCanInsertRef.current = false;
          }
        }

      } else {
        // Simulated responses for non-grammar-fix operations.
        await new Promise<void>(r => setTimeout(r, 800));

        if (op === 'suggestions') {
          const context = selectedText || fullText.slice(-200);
          result = context
            ? `Here is a suggested continuation:\n\n"${context.trim()}… and this idea can be expanded further by considering the broader implications and exploring related perspectives that enrich the original thought."`
            : 'Start writing to get AI suggestions.';
        } else if (op === 'summarize') {
          const text = selectedText || fullText;
          const wordCount = text.trim().split(/\s+/).length;
          result = text.trim()
            ? `Summary (${wordCount} words → ~${Math.max(1, Math.round(wordCount * 0.15))} words):\n\nThis document covers key topics with relevant details. The main ideas are presented clearly and the content addresses the core subject matter effectively.`
            : 'No text to summarize.';
        } else if (op === 'change-tone' && toneValues) {
          const text = selectedText || fullText.slice(0, 300);
          const formalLabel = toneValues.formal > 66 ? 'formal' : toneValues.formal < 33 ? 'informal' : 'neutral';
          const moodLabel = toneValues.cheerful > 66 ? 'cheerful' : toneValues.cheerful < 33 ? 'reserved' : 'balanced';
          const lengthLabel = toneValues.verbose > 66 ? 'expanded' : toneValues.verbose < 33 ? 'condensed' : 'similar length';
          result = `Rewritten text (${formalLabel}, ${moodLabel}, ${lengthLabel}):\n\n${text.trim() || '(No text selected)'}`;
        }
      }

      aiInsertTextRef.current = customInsertText !== null
        ? customInsertText
        : result.split('\n\n').slice(1).join('\n\n') || result;
      setAiResult(result);
    } catch {
      setAiError('AI writing is unavailable. Please try again.');
    } finally {
      setAiLoading(false);
    }
  }, [editor]);

  const handleAiInsert = useCallback(() => {
    if (!editor || !aiInsertTextRef.current) return;
    const text = aiInsertTextRef.current;
    const { from, to, empty } = editor.state.selection;
    if (aiOperation === 'grammar-fix') {
      const range = grammarAiRangeRef.current;
      if (range) {
        editor.chain().focus().setTextSelection({ from: range.from, to: range.to }).insertContent(text).run();
        grammarAiRangeRef.current = null;
      }
    } else if (aiOperation === 'change-tone' && !empty) {
      editor.chain().focus().setTextSelection({ from, to }).insertContent(text).run();
    } else if (aiOperation === 'summarize' && !empty) {
      editor.chain().focus().setTextSelection({ from, to }).insertContent(text).run();
    } else {
      editor.chain().focus().insertContentAt(editor.state.selection.to, ' ' + text).run();
    }
    panels.close('ai');
  }, [editor, aiOperation]);

  const handleApplyGrammarFix = useCallback((from: number, to: number, replacement: string) => {
    editor?.chain().focus().setTextSelection({ from, to }).insertContent(replacement).run();
  }, [editor]);

  const handleAiGrammarFix = useCallback(() => {
    if (!editor || !grammarIssue) return;
    const issueText = editor.state.doc.textBetween(grammarIssue.from, grammarIssue.to);
    grammarAiRangeRef.current = { from: grammarIssue.from, to: grammarIssue.to };
    runAiOperation('grammar-fix', undefined, {
      message: grammarIssue.message,
      issueText,
      suggestion: grammarIssue.suggestion,
      category: grammarIssue.category,
    });
  }, [editor, grammarIssue, runAiOperation]);

  /**
   * Replace the document with a `.docx` picked off disk.
   *
   * Read with the same parser the load path uses, so an imported Word file
   * arrives with its margins, headers, footers and footnotes rather than with
   * only the parts of it that survive a conversion to HTML. Its layout is
   * applied for the same reason — page setup is part of what was imported.
   */
  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !editor) return;
    const { readDocx } = await import('@/lib/ooxml/docx/read');
    const model = await readDocx(new Uint8Array(await file.arrayBuffer()));
    editor.commands.setContent(model.doc, true);
    applyLayoutMeta(model.meta);
  };

  const handlePrint = useCallback(async () => {
    if (!editor) return;
    printDoc(title, await inlineDriveImagesInHtml(editor.getHTML()), pageSetup);
  }, [editor, title, pageSetup]);

  const handleExport = async (format: string) => {
    if (!editor) return;
    // PDF and HTML build from this HTML somewhere that has no access to Drive,
    // so referenced images are inlined on the way out. The Word export builds
    // from the model instead and resolves its own images.
    pendingExportHtmlRef.current = format === 'docx'
      ? editor.getHTML()
      : await inlineDriveImagesInHtml(editor.getHTML());
    setSaveAsFormat(format);
    setShowSaveAs(true);
  };

  const handleSaveAs = async (opts: SaveAsOptions) => {
    console.log('[handleSaveAs] called', { opts, saveAsFormat });
    const html = pendingExportHtmlRef.current;
    console.log('[handleSaveAs] html length:', html.length);
    const ext: Record<string, string> = { pdf: '.pdf', docx: '.docx', dotx: '.dotx', html: '.html', txt: '.txt' };
    const filename = opts.filename.includes('.') ? opts.filename : opts.filename + (ext[saveAsFormat] ?? '');
    let blob: Blob;

    if (saveAsFormat === 'pdf') {
      console.log('[handleSaveAs] building PDF blob');
      // pdfmake only embeds PNG and JPEG bytes, so anything else in the
      // document (WebP, GIF, SVG, AVIF) is re-encoded first — otherwise one
      // such image fails the entire export.
      const { html: pdfHtml, dropped } = await normalizeImagesForPdf(html);
      if (dropped.length > 0) {
        console.warn('[handleSaveAs] images left out of the PDF:', dropped);
        toast.warning(
          dropped.length === 1
            ? 'One image could not be added to the PDF and was left out.'
            : `${dropped.length} images could not be added to the PDF and were left out.`,
        );
      }
      blob = await buildPdfBlob(pdfHtml, pageSetup, opts, {
        config: headerFooter, title, properties: docProperties,
      });
      console.log('[handleSaveAs] PDF blob built, size:', blob.size);
    } else if (saveAsFormat === 'docx' || saveAsFormat === 'dotx') {
      // Built from the model rather than from `html`: this is the same writer
      // the autosave uses, so an exported copy is byte-for-byte the document
      // that is stored — headers, footnotes, page setup and all. It resolves
      // its own images, so the inlined export HTML is not what it wants.
      //
      // A template (issue #128) is the same package declared as one. Saved to
      // Drive it goes up under the template mime type, and that is the whole
      // of what makes it a template there — it is listed by New from template
      // and opens back in this editor as itself.
      if (!editor) return;
      const model: DocModel = {
        doc: editor.getJSON() as DocModel['doc'],
        meta: layoutMetaRef.current,
      };
      const docx = await buildDocxBytes(model, title);
      const asTemplate = saveAsFormat === 'dotx';
      const bytes = asTemplate ? await setDocxPackageKind(docx, 'template') : docx;
      blob = new Blob([bytes as unknown as BlobPart], {
        type: asTemplate ? OOXML_TEMPLATE_MIME.dotx : OFFICE_MIME.docx,
      });
    } else if (saveAsFormat === 'html') {
      blob = buildHtmlBlob(title, html);
    } else {
      const text = editor?.getText({ blockSeparator: '\n\n' }) ?? '';
      blob = new Blob([text], { type: 'text/plain' });
    }

    if (opts.location === 'drive') {
      console.log('[handleSaveAs] uploading to Drive, folderId:', opts.folderId);
      const file = new File([blob], filename, { type: blob.type });
      // A Save As into Drive is a Drive file like any other and is encrypted
      // like any other. It used to go up in the clear, which meant exporting a
      // document to PDF was a way of putting its contents in readable storage.
      try {
        await uploadDriveFile(file, currentUser?.id, { folderId: opts.folderId });
      } catch (err) {
        if (isMissingEncryptionKey(err)) {
          toast.warning(ENCRYPTION_WARNING_MESSAGE);
          setShowSaveAs(false);
          return;
        }
        throw err;
      }
      console.log('[handleSaveAs] Drive upload complete');
      if (saveAsFormat === 'dotx') {
        queryClient.invalidateQueries({ queryKey: ['doc-templates'] });
        toast.success(`Saved “${filename}” as a template`);
      }
    } else {
      console.log('[handleSaveAs] downloading locally');
      downloadBlob(blob, filename);
    }
    console.log('[handleSaveAs] closing dialog');
    setShowSaveAs(false);
  };

  const { words: wordCount, characters: charCount } = useDocumentCounts(editor);
  // The status bar carries the page count and language in the new looks (LF5); classic keeps its own.
  const [look] = usePreference('appearance.look');
  const newLook = look !== 'classic';

  const { widthPx, heightPx } = useMemo(() => pageDimensions(pageSetup), [pageSetup]);
  const contentHeightPx = heightPx - pageSetup.marginTop - pageSetup.marginBottom;
  pageSizeRef.current = { widthPx, heightPx };
  pageSignatureRef.current = () => {
    const page = pageRef.current;
    if (!editor || !page) return null;
    return docFirstPageSignature(editor, page, heightPx, zoomLevel / 100, [
      pageSetup, headerFooter, watermarkText, docTheme,
    ]);
  };

  // Record what page one looks like as opened, once the stored body is in and
  // pagination has had a moment to lay it out — or draw it, for a document
  // that has never had a preview.
  const hasStoredPreview = !!officeFileMeta?.coverThumbnailUrl;
  useEffect(() => {
    if (!officeMode || !editor || officeContent === null || !syncReady) return;
    const timer = setTimeout(() => {
      const signature = pageSignatureRef.current();
      if (signature !== null) preview.loaded(signature, hasStoredPreview);
    }, 1_500);
    return () => clearTimeout(timer);
  }, [officeMode, editor, officeContent, syncReady, hasStoredPreview, preview]);

  const pageStyle: React.CSSProperties = {
    width: widthPx,
    paddingTop: pageSetup.marginTop,
    paddingBottom: pageSetup.marginBottom,
    paddingLeft: pageSetup.marginLeft,
    paddingRight: pageSetup.marginRight,
    ...(bgColor ? { backgroundColor: bgColor } : {}),
  };

  // One page occupies a full sheet followed by the gap before the next sheet,
  // so page k starts at k * pageStride. PaginationExtension breaks content on
  // the same stride — the two must agree or text lands in the gap.
  const pageStride = heightPx + PAGE_GAP_PX;
  const totalPages = Math.max(1, contentPages);
  // Height of the whole stack of sheets: N pages with N-1 gaps between them.
  const pageStackHeight = totalPages * pageStride - PAGE_GAP_PX;

  // Gradient that renders the 0.5-in gray gaps between pages as backgroundImage
  // on the page div, so text always renders on top and is never obscured.
  const pageGapBackground = useMemo(() => {
    if (totalPages <= 1) return undefined;
    const gapColor = 'var(--color-bg-secondary, #f1f3f4)';
    const stops: string[] = [];
    for (let i = 0; i < totalPages - 1; i++) {
      const g0 = i * pageStride + heightPx;
      const g1 = g0 + PAGE_GAP_PX;
      stops.push(
        `transparent ${g0}px`,
        `${gapColor} ${g0}px`,
        `${gapColor} ${g1}px`,
        `transparent ${g1}px`,
      );
    }
    return `linear-gradient(to bottom, transparent 0px, ${stops.join(', ')}, transparent 100%)`;
  }, [totalPages, heightPx, pageStride]);

  // Feed the page geometry to the pagination plugin, which pushes any block
  // that would straddle a boundary down to the next page's content area.
  useEffect(() => {
    if (!editor) return;
    setPageMetrics(editor, {
      pageHeight: heightPx,
      marginTop: pageSetup.marginTop,
      marginBottom: pageSetup.marginBottom,
      gap: PAGE_GAP_PX,
      splitParagraphs,
    });
  }, [editor, heightPx, pageSetup.marginTop, pageSetup.marginBottom, splitParagraphs]);

  // Feed the field codes what they resolve against. `page` is not in here —
  // it is a property of where each individual field landed, which only the
  // layout knows, so the extension measures it against `pageStride`.
  useEffect(() => {
    if (!editor) return;
    setDocFieldContext(editor, {
      title,
      pages: totalPages,
      properties: docProperties,
      pageStride,
    });
  }, [editor, title, totalPages, docProperties, pageStride]);

  const handleRefreshFields = useCallback(() => {
    editor?.commands.refreshDocFields();
  }, [editor]);

  const handleToggleFieldCodes = useCallback(() => {
    if (!editor) return;
    setShowFieldCodes(prev => {
      const next = !prev;
      editor.commands.setAllDocFieldCodes(next);
      return next;
    });
  }, [editor]);

  const handleInsertField = useCallback(
    (code: string, arg: string | null) => {
      editor?.chain().focus().insertDocField({ code, arg }).run();
    },
    [editor],
  );

  const handleSaveDocProperties = useCallback(
    (properties: DocProperties) => {
      setDocProperties(properties);
      if (!editor) return;
      // Properties live in `_meta`, not in the Tiptap doc, so editing them
      // fires no `onUpdate` and would otherwise sit unsaved until the next
      // keystroke — and every field reading them would keep showing the old
      // value until something else forced a repaint.
      const meta: LayoutMeta = { ...layoutMetaRef.current, properties };
      layoutMetaRef.current = meta;
      setDocFieldContext(editor, { properties });
      const content = serializeContent(editor.getJSON(), meta);
      pendingContent.current = content;
      setSaveStatus('unsaved');
      if (autoSaveTimer.current) clearTimeout(autoSaveTimer.current);
      autoSaveTimer.current = setTimeout(
        () => triggerSave(content, { title: titleRef.current }),
        AUTO_SAVE_DELAY_MS,
      );
    },
    [editor, triggerSave],
  );

  const handleToggleSplitParagraphs = useCallback(() => {
    preferences.set('docs.splitParagraphs', !preferences.get('docs.splitParagraphs'));
  }, []);

  // Track the page div's scroll height, so pageZoomWrap can be sized to hold
  // whatever the sheet actually renders. Content no spacer can rescue — a
  // full-page image, a table taller than the printable area — runs past the
  // stack of sheets, and the wrapper has to grow with it rather than clip it.
  // Not what the page count is measured from; see `contentPages`.
  // Attached via a callback ref rather than an effect: the page div does not
  // exist on first render (the loading spinner is returned instead), so a
  // mount-time effect would find a null ref, never observe anything, and leave
  // pageScrollHeight at 0 — which sizes pageZoomWrap to a single page and clips
  // everything past page 1.
  const attachPageRef = useCallback((el: HTMLDivElement | null) => {
    pageRef.current = el;
    pageResizeObsRef.current?.disconnect();
    pageResizeObsRef.current = null;
    if (!el) return;
    setPageScrollHeight(el.scrollHeight);
    const obs = new ResizeObserver(() => setPageScrollHeight(el.scrollHeight));
    obs.observe(el);
    pageResizeObsRef.current = obs;
  }, []);

  useEffect(() => () => {
    pageResizeObsRef.current?.disconnect();
    pageResizeObsRef.current = null;
  }, []);

  // The page count can now fall as well as rise — deleting content or turning a
  // document landscape both shorten it — so the page being viewed has to come
  // back with it, or single page mode snaps the scroll past the last sheet.
  useEffect(() => {
    setCurrentPage(p => Math.min(p, totalPages));
  }, [totalPages]);

  // Snap scroll position when single page mode, current page, or zoom changes
  useEffect(() => {
    if (!singlePageMode || !editorScrollRef.current) return;
    editorScrollRef.current.scrollTop = (currentPage - 1) * pageStride * zoomLevel / 100;
  }, [singlePageMode, currentPage, pageStride, zoomLevel]);

  const handleEditorScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    if (sideRulerColRef.current) {
      sideRulerColRef.current.scrollTop = e.currentTarget.scrollTop;
    }
  }, []);

  const handleZoomFitPage = useCallback(() => {
    if (!editorScrollRef.current) return;
    const avail = editorScrollRef.current.clientHeight - 64;
    setZoomLevel(Math.max(10, Math.min(200, Math.floor(avail / heightPx * 100))));
  }, [heightPx]);

  const handleZoomFitWidth = useCallback(() => {
    if (!editorScrollRef.current) return;
    const rulerW = showRulers && !distractionFree ? 20 : 0;
    const avail = editorScrollRef.current.clientWidth - 48 - rulerW;
    setZoomLevel(Math.max(10, Math.min(200, Math.floor(avail / widthPx * 100))));
  }, [widthPx, showRulers, distractionFree]);

  if (isLoading || !docId) {
    return <Spinner size="lg" overlay />;
  }

  if (docNotFound) {
    return (
      <div className={styles.shell} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
        <div style={{ textAlign: 'center' }}>
          <p>Document not found</p>
          <button className={styles.backBtn} onClick={exitEditor}>
            <ArrowLeft size={16} />
            Back to Drive
          </button>
        </div>
      </div>
    );
  }

  const currentVersionPlaceholder: FileVersionItem = {
    id: '__current__',
    fileId: docId,
    versionNumber: 999,
    sizeBytes: 0,
    label: 'Current',
    createdAt: new Date().toISOString(),
  };
  const railPanels: RailPanel[] = [
    { id: 'outline', title: 'Outline', icon: <ListTree size={14} />, side: 'left', tour: 'docs-outline', content: <DocOutline editor={editor} /> },
    {
      id: 'comments',
      title: 'Comments',
      icon: <MessageSquare size={14} />,
      side: 'right',
      tour: 'docs-comments',
      content: (
        <CommentsPanel
          fileId={docId}
          initialText={commentInitialText}
          anchorQuote={commentAnchorQuote}
          onClearAnchor={clearCommentAnchor}
          anchorTexts={commentTexts}
          activeCommentId={activeCommentId}
          onSelectComment={selectCommentFromPanel}
          onCreated={onCommentCreated}
          onDeleted={onCommentDeleted}
        />
      ),
    },
    {
      id: 'history',
      title: 'Version history',
      icon: <History size={14} />,
      side: 'right',
      content: (
        <VersionHistoryPanel
          fileId={docId}
          onRestore={() => {
            queryClient.invalidateQueries({ queryKey: ['doc-content', docId] });
          }}
          compareEnabled
          onCompare={(v) => {
            setCompareVersion(v);
            panels.open('compare');
          }}
        />
      ),
    },
    {
      id: 'compare',
      title: 'Compare',
      icon: <GitCompare size={14} />,
      side: 'right',
      content: compareVersion && editor ? (
        <DocComparePanel
          fileId={docId}
          baseVersion={compareVersion}
          compareVersion={currentVersionPlaceholder}
          currentContent={serializeContent(editor.getJSON(), layoutMetaRef.current)}
        />
      ) : (
        <p className={styles.panelEmpty}>Pick a version in Version history to compare it with this one.</p>
      ),
    },
    {
      id: 'ai',
      title: 'AI',
      icon: <Sparkles size={14} />,
      side: 'right',
      content: (
        <AiPanel
          operation={aiOperation}
          result={aiResult}
          isLoading={aiLoading}
          error={aiError}
          hasSelection={editor ? !editor.state.selection.empty : false}
          onInsert={handleAiInsert}
          canInsert={aiOperation !== 'grammar-fix' || grammarAiCanInsertRef.current}
        />
      ),
    },
  ];

  return (
    <div className={distractionFree ? `${styles.shell} ${styles.distractionFreeShell}` : styles.shell}>
      {/* ── Top bar ── */}
      {!distractionFree && (<div className={styles.topbar}>
        <HamburgerMenu
          editor={editor}
          titleInputRef={titleInputRef}
          onSave={handleManualSave}
          onNewDoc={handleNewDoc}
          onNewFromTemplate={() => setShowTemplatePicker(true)}
          onDuplicate={handleDuplicate}
          onImport={() => importInputRef.current?.click()}
          onExport={handleExport}
          onPageSetup={() => setShowPageSetup(true)}
          onPrint={handlePrint}
          showOutline={panels.isOpen('outline')}
          onToggleOutline={() => panels.toggle('outline')}
          showHistory={panels.isOpen('history')}
          onToggleHistory={() => panels.toggle('history')}
          showComments={panels.isOpen('comments')}
          onToggleComments={() => panels.toggle('comments')}
          distractionFree={distractionFree}
          onToggleFocus={() => setDistractionFree(v => !v)}
          showRulers={showRulers}
          onToggleRulers={() => setShowRulers(v => !v)}
          singlePageMode={singlePageMode}
          onToggleSinglePage={() => { setSinglePageMode(v => !v); setCurrentPage(1); }}
          splitParagraphs={splitParagraphs}
          onToggleSplitParagraphs={handleToggleSplitParagraphs}
          onInsertImage={handleInsertImage}
          onHeaderFooter={() => enterHeaderFooterEdit()}
          onInsertFieldDialog={() => setShowInsertField(true)}
          onDocProperties={() => setShowDocProperties(true)}
          showFieldCodes={showFieldCodes}
          onToggleFieldCodes={handleToggleFieldCodes}
          onRefreshFields={handleRefreshFields}
          onInsertFootnote={handleInsertFootnote}
          onInsertCrossRef={handleInsertCrossRef}
          onWatermark={() => setShowWatermarkModal(true)}
          onTheme={() => setShowThemeModal(true)}
          onStylesPalette={() => setShowStylesPalette(true)}
          onInsertLocalImage={handleInsertLocalImage}
          onOpenFindReplace={() => setShowFindReplace(true)}
          grammarEnabled={grammarEnabled}
          onToggleGrammar={() => setGrammarEnabled(v => !v)}
          onAiSuggestions={() => runAiOperation('suggestions')}
          onAiSummarize={() => runAiOperation('summarize')}
          onAiChangeTone={() => setShowChangeTone(true)}
        />

        <button className={styles.backBtn} onClick={handleBack}>
          <ArrowLeft size={16} />
          Docs
        </button>

        <div className={styles.docIcon}>
          <FileText size={18} />
        </div>
        <EditorDocIcon app="docs" />

        <input
          ref={titleInputRef}
          className={styles.titleInput}
          data-tour="docs-title"
          value={title}
          onChange={e => setTitle(e.target.value)}
          onBlur={handleTitleBlur}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }}
          placeholder="Untitled document"
          spellCheck={false}
        />

        {isTemplate && (
          <span className={styles.templateBadge} title="This file is a Word template (.dotx)">
            Template
          </span>
        )}

        <div className={styles.topbarActions}>
          <EditorSaveState
            state={saveStatus === 'saving' ? 'saving' : saveStatus === 'unsaved' ? 'unsaved' : 'saved'}
            className={styles.saveStatus}
            classic={saveStatus === 'saving' ? 'Saving…' : saveStatus === 'unsaved' ? 'Unsaved changes' : 'All changes saved'}
          />

          <button
            className={styles.saveBtn}
            onClick={handleManualSave}
            disabled={officeVersionMutation.isPending || !isLocalWriter}
            title={isLocalWriter ? 'Save version (Ctrl+S)' : readOnly ? 'You can view this document but not edit it' : 'Another collaborator is the active writer'}
          >
            Save
          </button>

          {isTemplate && (
            <button
              className={styles.exportBtn}
              onClick={() => void handleUseThisTemplate()}
              disabled={usingTemplate}
              title="Create a new document from this template"
            >
              {usingTemplate ? 'Creating…' : 'Use template'}
            </button>
          )}

          <ShareButton
            users={remoteUsers.map(u => ({
              name: u.name,
              isWriter: u.clientId === remoteWriterClientId,
            }))}
            onShare={() => setShowShareDialog(true)}
            data-tour="share"
          />
          <EditorShellActions />

          <input
            ref={importInputRef}
            type="file"
            accept=".docx"
            className={styles.hiddenInput}
            onChange={handleImport}
          />

        </div>

      </div>)}

      {/* ── Toolbar ──
          Editing a band swaps the document toolbar for the band one: the slots
          are plain text with field tokens, so none of the character and
          paragraph formatting below would apply to what the caret is in. */}
      {!distractionFree && headerFooterEditing && (
        <HeaderFooterToolbar
          config={headerFooter}
          focus={headerFooterFocus}
          onToggleDifferentFirstPage={v => commitHeaderFooter({ ...layoutMetaRef.current.headerFooter, differentFirstPage: v })}
          onToggleDifferentEvenOdd={v => commitHeaderFooter({ ...layoutMetaRef.current.headerFooter, differentEvenOdd: v })}
          onMarginChange={handleHeaderFooterMargin}
          onInsertField={handleInsertHeaderFooterField}
          onGoToBand={handleGoToBand}
          onClearBand={handleClearHeaderFooterBand}
          onClose={exitHeaderFooterEdit}
        />
      )}
      {!distractionFree && !headerFooterEditing && (<Toolbar
        editor={editor}
        onInsertImage={handleInsertImage}
        onInsertDiagram={() => setShowInsertDiagram(true)}
        onInsertLocalImage={handleInsertLocalImage}
        onOpenStylesPalette={() => setShowStylesPalette(true)}
        onOpenImageProps={() => setShowImageProps(true)}
        onOpenTableCellModal={() => setShowTableCellModal(true)}
        grammarEnabled={grammarEnabled}
        onToggleGrammar={() => setGrammarEnabled(v => !v)}
        onAiSuggestions={() => runAiOperation('suggestions')}
        onAiSummarize={() => runAiOperation('summarize')}
        onAiChangeTone={() => setShowChangeTone(true)}
        onOpenFindReplace={() => setShowFindReplace(true)}
      />)}

      {/* ── Find & replace bar ── */}
      {!distractionFree && showFindReplace && editor && (
        <FindReplaceBar editor={editor} onClose={() => setShowFindReplace(false)} />
      )}

      {/* ── Track changes bar ── */}
      {!distractionFree && editor && (
        <TrackChangesBar
          editor={editor}
          suggestingMode={suggestingMode}
          onToggle={() => editor.commands.toggleSuggestingMode()}
        />
      )}

      {/* ── Main area ── */}
      <div className={styles.mainArea}>
        <PanelRail
          panels={railPanels}
          sides={DOC_SIDES}
          layout={panels.layout}
          onLayoutChange={panels.setLayout}
          defaultExpanded={DOC_PANELS_OPEN}
          railsHidden={distractionFree}
          className={styles.panelHost}
        >
          {/* Editor area: rulers + scroll */}
          <div className={styles.editorArea}>
            {/* ── Top ruler row ── */}
            {showRulers && !distractionFree && (
              <div className={styles.rulerRow}>
                <div className={styles.rulerCorner} />
                <div className={styles.topRulerOuter}>
                  <HorizontalRuler
                    pageWidthPx={widthPx}
                    marginLeftPx={pageSetup.marginLeft}
                    marginRightPx={pageSetup.marginRight}
                  />
                </div>
              </div>
            )}

            {/* ── Content row: side ruler + editor scroll ── */}
            <div className={styles.editorWithRuler}>
              {showRulers && !distractionFree && (
                <div ref={sideRulerColRef} className={styles.sideRulerCol}>
                  {/* 32px spacer matches editorScroll paddingTop so ruler y=0 aligns with page top */}
                  <div style={{ height: 32, flexShrink: 0 }} />
                  <VerticalRuler
                    pageHeightPx={heightPx}
                    marginTopPx={pageSetup.marginTop}
                    marginBottomPx={pageSetup.marginBottom}
                    gapPx={PAGE_GAP_PX}
                    totalPages={totalPages}
                  />
                </div>
              )}
              <div
                ref={editorScrollRef}
                className={`${styles.editorScroll}${singlePageMode ? ` ${styles.singlePageScroll}` : ''}`}
                style={singlePageMode ? { height: heightPx * zoomLevel / 100 + 64 } : undefined}
                onContextMenu={handleContextMenu}
                onScroll={handleEditorScroll}
              >
                <div
                  className={styles.pageZoomWrap}
                  style={{
                    width: widthPx * zoomLevel / 100,
                    height: Math.max(pageScrollHeight, pageStackHeight) * zoomLevel / 100,
                  }}
                >
                <div
                  ref={attachPageRef}
                  className={styles.page}
                  style={{
                    ...pageStyle,
                    margin: 0,
                    // Paint the last sheet full height rather than stopping where
                    // its text happens to end.
                    minHeight: pageStackHeight,
                    ...(pageGapBackground ? { backgroundImage: pageGapBackground } : {}),
                    ...(zoomLevel !== 100 ? { transform: `scale(${zoomLevel / 100})`, transformOrigin: 'top left' } : {}),
                  }}
                  // Double-click into a band to edit it, double-click the body to
                  // come back out — the way out has to be as findable as the way in.
                  onDoubleClick={headerFooterEditing ? exitHeaderFooterEdit : undefined}
                  {...(docTheme !== 'default'
                    ? { 'data-doc-theme': docTheme }
                    : {})}
                >
                  {/* ── Headers & footers (one band pair per page) ── */}
                  {/* Rendered even when empty: the blank bands are the
                      double-click target that opens the editor, as in Word. */}
                  <HeaderFooterLayer
                    ref={headerFooterLayerRef}
                    config={headerFooter}
                    totalPages={totalPages}
                    pageHeight={heightPx}
                    gap={PAGE_GAP_PX}
                    marginLeft={pageSetup.marginLeft}
                    marginRight={pageSetup.marginRight}
                    title={title}
                    properties={docProperties}
                    editing={headerFooterEditing}
                    focus={headerFooterFocus}
                    onFocusChange={setHeaderFooterFocus}
                    onSlotChange={handleHeaderFooterSlotChange}
                    onRequestEdit={enterHeaderFooterEdit}
                    onExitEdit={exitHeaderFooterEdit}
                  />
                  {/* ── Watermark ── */}
                  {watermarkText && (
                    <div className={styles.watermark} aria-hidden="true">{watermarkText}</div>
                  )}
                  <div
                    className={`${styles.editorContent}${headerFooterEditing ? ` ${styles.editorContentDimmed}` : ''}`}
                    // One content band tall at minimum, whatever the paper size —
                    // an empty document should be exactly one page, not one page
                    // plus whatever a hardcoded Letter column left over.
                    style={{ '--doc-content-min-height': `${contentHeightPx}px` } as React.CSSProperties}
                    onClick={handleCrossRefClick}
                  >
                    <EditorContent editor={editor} />
                  </div>
                  {/* ── Footnote list ── */}
                  {editor && (() => {
                    void editorVersion;
                    const notes = getFootnoteItems(editor);
                    if (notes.length === 0) return null;
                    return (
                      <div className={styles.footnoteList}>
                        <div className={styles.footnoteDivider} />
                        {notes.map(n => (
                          <div key={n.id} id={`footnote-${n.id}`} className={styles.footnoteItem}>
                            <sup>{n.number}</sup> {n.text || '(empty footnote)'}
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                </div>
                </div>{/* end pageZoomWrap */}
              </div>
            </div>

            {/* ── Single page navigation ── */}
            {singlePageMode && !distractionFree && (
              <div className={styles.pageNav}>
                <button
                  className={styles.pageNavBtn}
                  onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                  disabled={currentPage <= 1}
                >
                  <ChevronLeft size={14} /> Prev
                </button>
                <span>Page {currentPage} of {totalPages}</span>
                <button
                  className={styles.pageNavBtn}
                  onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                  disabled={currentPage >= totalPages}
                >
                  Next <ChevronRight size={14} />
                </button>
              </div>
            )}
          </div>
        </PanelRail>
      </div>

      {/* ── Status bar ── */}
      {!distractionFree && (
        <div className={styles.statusBar}>
          {newLook && <span>{contentPages === 1 ? 'Page 1 of 1' : `${contentPages.toLocaleString()} pages`}</span>}
          <span>{wordCount.toLocaleString()} words</span>
          <span>{charCount.toLocaleString()} characters</span>
          {newLook && <span>English</span>}
          {charCount > 1_020_000 && (
            <span style={{ color: 'var(--palette-red-50)' }}>
              ⚠ Approaching 1M character limit ({charCount.toLocaleString()} / 1,020,000)
            </span>
          )}
          <div className={styles.zoomControls}>
            <button className={styles.zoomBtn} onClick={handleZoomFitPage} title="Zoom to fit entire page">Fit page</button>
            <button className={styles.zoomBtn} onClick={handleZoomFitWidth} title="Zoom to fit page width">Fit width</button>
            <ZoomSlider value={zoomLevel} onChange={setZoomLevel} min={10} max={200} step={10} />
          </div>
        </div>
      )}

      {distractionFree && (
        <button className={styles.dfmExitBtn} onClick={() => setDistractionFree(false)}>
          <Minimize2 size={14} /> Exit focus
        </button>
      )}

      {showPageSetup && (
        <PageSetupModal pageSetup={pageSetup} onSave={handlePageSetupSave} onClose={() => setShowPageSetup(false)} />
      )}

      {/* Opens itself when a `{{` token is being typed; draws nothing otherwise. */}
      <FieldSuggestionMenu editor={editor} />


      {contextMenu && editor && (
        <EditorContextMenu
          editor={editor}
          x={contextMenu.x}
          y={contextMenu.y}
          hasSelection={!editor.state.selection.empty}
          onClose={() => {
            setContextMenu(null);
            setSpellWord(undefined);
            setSpellWordRange(null);
            setSpellSuggestions(undefined);
            setGrammarIssue(null);
          }}
          onAddComment={handleAddComment}
          onInsertLink={handleInsertLink}
          spellWord={spellWord}
          spellSuggestions={spellSuggestions}
          onApplySuggestion={handleApplySuggestion}
          {...(grammarIssue ? {
            grammarMessage: grammarIssue.message,
            grammarSuggestion: grammarIssue.suggestion,
            grammarRange: { from: grammarIssue.from, to: grammarIssue.to },
            onApplyGrammarFix: handleApplyGrammarFix,
            onAiGrammarFix: handleAiGrammarFix,
          } : {})}
          isImageActive={!!(contextMenu?.isOnImage)}
          onImageProperties={() => {
            setContextMenu(null);
            setSpellWord(undefined);
            setSpellWordRange(null);
            setSpellSuggestions(undefined);
            setGrammarIssue(null);
            setShowImageProps(true);
          }}
        />
      )}

      {canvasPasteDialog}

      {sheetPasteDialogState && (
        <PasteChoiceDialog
          previewData={sheetPasteDialogState.previewData}
          onPasteAsTable={sheetPasteDialogState.onPasteAsTable}
          onPasteAsEmbed={sheetPasteDialogState.onPasteAsEmbed}
          onClose={sheetPasteDialogState.onClose}
        />
      )}

      {/* ── Layout & structure modals ── */}
      {showWatermarkModal && (
        <WatermarkModal
          watermarkText={watermarkText}
          bgColor={bgColor}
          onSave={handleWatermarkSave}
          onClose={() => setShowWatermarkModal(false)}
        />
      )}
      {showThemeModal && (
        <ThemeModal
          currentTheme={docTheme}
          onSave={handleThemeSave}
          onClose={() => setShowThemeModal(false)}
        />
      )}

      {/* ── Field codes ── */}
      {showDocProperties && (
        <DocPropertiesModal
          properties={docProperties}
          onSave={handleSaveDocProperties}
          onClose={() => setShowDocProperties(false)}
        />
      )}
      {showInsertField && (
        <InsertFieldDialog
          onInsert={handleInsertField}
          onClose={() => setShowInsertField(false)}
        />
      )}

      {/* ── Advanced formatting modals ── */}
      {showStylesPalette && editor && (
        <ParagraphStylesModal
          editor={editor}
          onClose={() => setShowStylesPalette(false)}
        />
      )}
      {showImageProps && editor && (
        <ImagePropertiesModal
          editor={editor}
          initialAttrs={{
            src:         editor.getAttributes('image').src as string | undefined,
            width:       editor.getAttributes('image').width as string | null | undefined,
            alignment:   editor.getAttributes('image').alignment as string | undefined,
            alt:         editor.getAttributes('image').alt as string | undefined,
            title:       editor.getAttributes('image').title as string | undefined,
            caption:     editor.getAttributes('image').caption as string | undefined,
            border:      editor.getAttributes('image').border as string | null | undefined,
            shadow:      editor.getAttributes('image').shadow as string | undefined,
            imageFilter: editor.getAttributes('image').imageFilter as string | null | undefined,
          }}
          onClose={() => setShowImageProps(false)}
        />
      )}
      {showTableCellModal && editor && (
        <TableCellModal
          editor={editor}
          onClose={() => setShowTableCellModal(false)}
        />
      )}

      {showTemplatePicker && (
        <DocTemplatePickerModal
          onClose={() => setShowTemplatePicker(false)}
          onCreated={(id) => {
            setShowTemplatePicker(false);
            router.push(`/docs/editor?id=${id}`);
          }}
        />
      )}

      {/* ── Editing tools modals (feature gap #3) ── */}
      {showSaveAs && (
        <SaveAsDialog
          defaultFilename={`${title || 'Untitled document'}.${saveAsFormat}`}
          format={saveAsFormat}
          onSave={handleSaveAs}
          onClose={() => setShowSaveAs(false)}
        />
      )}

      {showChangeTone && (
        <ChangeToneDialog
          hasSelection={editor ? !editor.state.selection.empty : false}
          onApply={(values) => {
            setShowChangeTone(false);
            runAiOperation('change-tone', values);
          }}
          onClose={() => setShowChangeTone(false)}
        />
      )}


      {showShareDialog && officeFileMeta && (
        <ShareDialog
          resource={officeFileMeta as unknown as FileItem}
          resourceType="file"
          onClose={() => setShowShareDialog(false)}
        />
      )}

      {showInsertDiagram && (
        <InsertDiagramDocDialog
          onInsert={(diagramId, title: string) => {
            editor?.chain().focus().insertContent({
              type: 'diagramEmbed',
              attrs: { diagramId, pageIndex: '0', title },
            }).run();
            setShowInsertDiagram(false);
          }}
          onClose={() => setShowInsertDiagram(false)}
        />
      )}

      {insertImageSource && (
        <InsertImageDialog
          defaultSource={insertImageSource}
          onInsert={({ src, driveFileId }) => {
            // Store a reference to the Drive file; the bytes never enter the
            // document. `src` is only the fallback for an image the picker
            // could not store (no `driveFileId`), which keeps old behaviour
            // rather than dropping the insert.
            editor?.chain().focus().setImage({ src: driveFileId ? driveImageRef(driveFileId) : src }).run();
            setInsertImageSource(null);
          }}
          onClose={() => setInsertImageSource(null)}
        />
      )}
    </div>
  );
}
