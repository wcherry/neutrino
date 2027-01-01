'use client';

import React, { useState } from 'react';
import {
  ArrowLeft,
  MousePointer2,
  Hand,
  Minus,
  Type,
  Undo2,
  Redo2,
  Save,
  MessageSquare,
  AlignLeft,
  AlignCenter,
  AlignRight,
  AlignStartVertical,
  AlignCenterVertical,
  AlignEndVertical,
  ChevronUp,
  ChevronDown,
  ArrowUpToLine,
  ArrowDownToLine,
  // Phase 4 — Whiteboard
  Pen,
  Highlighter,
  Eraser,
  Presentation,
  // Phase 5 — Layout
  Network,
  // Phase 6 — Data
  Database,
  // Phase 7 — IO
  Upload,
  Download,
  // Phase 8 — Developer
  Code2,
  // Phase 10 — AI
  Sparkles,
  Layers,
  PanelRight,
} from 'lucide-react';
import { ColorPickerPopover, ShareButton } from '@neutrino/ui';
import type { EditorSelection, SelectionMode } from '../types';
import type { AlignDirection } from './utils/shapeUtils';
import type { LayoutAlgorithm } from './layout/layoutEngine';
import { useAvailableFonts } from '@/hooks/useAvailableFonts';
import { DiagramHamburgerMenu } from './DiagramHamburgerMenu';
import type { DiagramFormat } from '@neutrino/api-diagrams';
import { ToolbarItems, type ToolDef } from '@/components/editorChrome/ToolbarItems';
import { EditorDocIcon, EditorSaveState } from '@/components/editorChrome/EditorTitle';
import { EditorShellActions } from '@/components/editorChrome/EditorShellActions';
import styles from './DiagramToolbar.module.css';

export interface TextDefaults {
  fontSize: number;
  fontFamily: string;
  textColor: string;
}

interface DiagramToolbarProps {
  title: string;
  titleEditing: boolean;
  onTitleClick: () => void;
  onTitleChange: (t: string) => void;
  onTitleBlur: () => void;
  mode: SelectionMode;
  onModeChange: (m: SelectionMode) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onSave: () => void;
  isSaving: boolean;
  onToggleComments: () => void;
  showComments: boolean;
  onToggleData: () => void;
  showData: boolean;
  onToggleDeveloper: () => void;
  showDeveloper: boolean;
  onToggleAi: () => void;
  showAi: boolean;
  onExport: () => void;
  onImport: () => void;
  onRunLayout: (alg: LayoutAlgorithm) => void;
  onPresentation: () => void;
  selection: EditorSelection;
  onAlign: (dir: AlignDirection) => void;
  onDistribute: (axis: 'horizontal' | 'vertical') => void;
  onBringForward: () => void;
  onSendBackward: () => void;
  onBringToFront: () => void;
  onSendToBack: () => void;
  remoteUsers: Array<{ name: string }>;
  onShare: () => void;
  /** Active pen/highlighter color */
  drawColor: string;
  onDrawColorChange: (color: string) => void;
  /** Default style applied to new text-tool boxes */
  textDefaults: TextDefaults;
  onTextDefaultsChange: (changes: Partial<TextDefaults>) => void;
  onBack: () => void;
  onNewDiagram: () => void;
  /** The format the open file is stored in; shown on the menu's Save entry. */
  format: DiagramFormat;
  onSaveAs: (format: DiagramFormat) => void;
  onDuplicate: () => void;
  onDeleteClick: () => void;
}

export function DiagramToolbar({
  title, titleEditing, onTitleClick, onTitleChange, onTitleBlur,
  mode, onModeChange,
  canUndo, canRedo, onUndo, onRedo,
  onSave, isSaving,
  onToggleComments, showComments,
  onToggleData, showData,
  onToggleDeveloper, showDeveloper,
  onToggleAi, showAi,
  onExport, onImport,
  onRunLayout,
  onPresentation,
  selection,
  onAlign, onDistribute,
  onBringForward, onSendBackward, onBringToFront, onSendToBack,
  remoteUsers,
  onShare,
  drawColor,
  onDrawColorChange,
  textDefaults,
  onTextDefaultsChange,
  onBack,
  onNewDiagram,
  format,
  onSaveAs,
  onDuplicate,
  onDeleteClick,
}: DiagramToolbarProps) {
  const hasSelection = selection.shapeIds.size > 0 || selection.connectorIds.size > 0;
  const hasMultiSelection = selection.shapeIds.size >= 2;
  const [showLayoutMenu, setShowLayoutMenu] = useState(false);
  const [showTextMenu, setShowTextMenu] = useState(false);
  const { fontFamilyNames } = useAvailableFonts();

  const isDrawing = mode === 'pen' || mode === 'pencil' || mode === 'highlighter' || mode === 'eraser';

  // Tool groups either side of the title (U10, lib/editorToolbars.ts), with the dividers the
  // toolbar always drew; Back, the menu, the title, Share and Save stay put.
  // Align and Arrange draw the divider after themselves; folded into one button (issue #57), their
  // panel holds the buttons alone.
  const alignButtons = (
    <>
      <button className={styles.toolBtn} onClick={() => onAlign('left')} title="Align left"><AlignLeft size={15} /></button>
      <button className={styles.toolBtn} onClick={() => onAlign('center-h')} title="Align center"><AlignCenter size={15} /></button>
      <button className={styles.toolBtn} onClick={() => onAlign('right')} title="Align right"><AlignRight size={15} /></button>
      <button className={styles.toolBtn} onClick={() => onAlign('top')} title="Align top"><AlignStartVertical size={15} /></button>
      <button className={styles.toolBtn} onClick={() => onAlign('center-v')} title="Align middle"><AlignCenterVertical size={15} /></button>
      <button className={styles.toolBtn} onClick={() => onAlign('bottom')} title="Align bottom"><AlignEndVertical size={15} /></button>
    </>
  );
  const arrangeButtons = (
    <>
      <button className={styles.toolBtn} onClick={onBringToFront} title="Bring to front"><ArrowUpToLine size={15} /></button>
      <button className={styles.toolBtn} onClick={onBringForward} title="Bring forward"><ChevronUp size={15} /></button>
      <button className={styles.toolBtn} onClick={onSendBackward} title="Send backward"><ChevronDown size={15} /></button>
      <button className={styles.toolBtn} onClick={onSendToBack} title="Send to back"><ArrowDownToLine size={15} /></button>
    </>
  );
  const DrawIcon = mode === 'highlighter' ? Highlighter : mode === 'eraser' ? Eraser : Pen;

  const tools: ToolDef[] = [
    {
      id: 'modes',
      render: () => (
        <>
          <button
            className={`${styles.toolBtn} ${mode === 'select' ? styles.active : ''}`}
            onClick={() => onModeChange('select')}
            title="Select (V)"
          >
            <MousePointer2 size={16} />
          </button>
          <button
            className={`${styles.toolBtn} ${mode === 'pan' ? styles.active : ''}`}
            onClick={() => onModeChange('pan')}
            title="Pan (H)"
          >
            <Hand size={16} />
          </button>
          <button
            className={`${styles.toolBtn} ${mode === 'connector' ? styles.active : ''}`}
            onClick={() => onModeChange('connector')}
            title="Connector"
          >
            <Minus size={16} style={{ transform: 'rotate(-45deg)' }} />
          </button>
          <button
            className={`${styles.toolBtn} ${mode === 'text' ? styles.active : ''}`}
            onClick={() => onModeChange('text')}
            title="Text (T)"
          >
            <Type size={16} />
          </button>
          {mode === 'text' && (
            <div className={styles.layoutMenu}>
              <button
                className={`${styles.toolBtn} ${showTextMenu ? styles.active : ''}`}
                onClick={() => setShowTextMenu((v) => !v)}
                title="Text defaults"
              >
                <ChevronDown size={13} />
              </button>
              {showTextMenu && (
                <div className={`${styles.dropdown} ${styles.textDefaultsDropdown}`}>
                  <div className={styles.textDefaultsRow}>
                    <label htmlFor="diagram-toolbar-font">Font</label>
                    <select id="diagram-toolbar-font"
                      value={textDefaults.fontFamily}
                      onChange={(e) => onTextDefaultsChange({ fontFamily: e.target.value })}
                      className={styles.textDefaultsSelect}
                    >
                      {fontFamilyNames.map((f) => (
                        <option key={f.value} value={f.value}>{f.label}</option>
                      ))}
                    </select>
                  </div>
                  <div className={styles.textDefaultsRow}>
                    <label htmlFor="diagram-toolbar-size">Size</label>
                    <input id="diagram-toolbar-size"
                      type="number"
                      min={8}
                      max={72}
                      value={textDefaults.fontSize}
                      onChange={(e) => onTextDefaultsChange({ fontSize: Number(e.target.value) })}
                      className={styles.textDefaultsNumber}
                    />
                  </div>
                  <div className={styles.textDefaultsRow}>
                    <label>Color</label>
                    <ColorPickerPopover
                      color={textDefaults.textColor}
                      onChange={(hex) => onTextDefaultsChange({ textColor: hex })}
                      title="Text color"
                    >
                      <span
                        className={styles.colorSwatch}
                        style={{ background: textDefaults.textColor }}
                      />
                    </ColorPickerPopover>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      ),
    },
    {
      id: 'whiteboard',
      collapse: { icon: <DrawIcon size={15} /> },
      render: () => (
        <>
          {/* Phase 4 — Whiteboard tools */}
          <button
            className={`${styles.toolBtn} ${mode === 'pen' ? styles.active : ''}`}
            onClick={() => onModeChange('pen')}
            title="Pen"
          >
            <Pen size={15} />
          </button>
          <button
            className={`${styles.toolBtn} ${mode === 'highlighter' ? styles.active : ''}`}
            onClick={() => onModeChange('highlighter')}
            title="Highlighter"
          >
            <Highlighter size={15} />
          </button>
          <button
            className={`${styles.toolBtn} ${mode === 'eraser' ? styles.active : ''}`}
            onClick={() => onModeChange('eraser')}
            title="Eraser"
          >
            <Eraser size={15} />
          </button>

          {isDrawing && (
            <ColorPickerPopover
              color={drawColor}
              onChange={onDrawColorChange}
              title="Drawing color"
            >
              <span className={styles.colorSwatch} style={{ background: drawColor }} />
            </ColorPickerPopover>
          )}
        </>
      ),
    },
    {
      id: 'history',
      render: () => (
        <>
          <button
            className={styles.toolBtn}
            onClick={onUndo}
            disabled={!canUndo}
            title="Undo (⌘Z)"
          >
            <Undo2 size={16} />
          </button>
          <button
            className={styles.toolBtn}
            onClick={onRedo}
            disabled={!canRedo}
            title="Redo (⌘⇧Z)"
          >
            <Redo2 size={16} />
          </button>
        </>
      ),
    },
    {
      id: 'align',
      joined: true,
      render: () => hasMultiSelection ? <>{alignButtons}<div className={styles.divider} /></> : null,
      collapse: { icon: <AlignLeft size={15} />, panel: () => alignButtons },
    },
    {
      id: 'arrange',
      joined: true,
      render: () => hasSelection ? <>{arrangeButtons}<div className={styles.divider} /></> : null,
      collapse: { icon: <Layers size={15} />, panel: () => arrangeButtons },
    },
    {
      id: 'layout',
      joined: true,
      render: () => (
        <div className={styles.layoutMenu}>
          <button
            className={`${styles.toolBtn} ${showLayoutMenu ? styles.active : ''}`}
            onClick={() => setShowLayoutMenu((v) => !v)}
            title="Auto layout"
          >
            <Network size={15} />
          </button>
          {showLayoutMenu && (
            <div className={styles.dropdown}>
              {([
                ['hierarchical', 'Hierarchical (top-down)'],
                ['flow',         'Flow (left-to-right)'],
                ['force',        'Force-directed'],
                ['grid',         'Grid'],
              ] as [LayoutAlgorithm, string][]).map(([alg, label]) => (
                <button
                  key={alg}
                  className={styles.dropdownItem}
                  onClick={() => { onRunLayout(alg); setShowLayoutMenu(false); }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      ),
    },
    {
      id: 'panels',
      collapse: { icon: <PanelRight size={15} /> },
      render: () => (
        <>
          {/* Phase 6 — Data panel */}
          <button
            className={`${styles.toolBtn} ${showData ? styles.active : ''}`}
            onClick={onToggleData}
            title="Data panel"
          >
            <Database size={15} />
          </button>

          {/* Phase 8 — Developer panel */}
          <button
            className={`${styles.toolBtn} ${showDeveloper ? styles.active : ''}`}
            onClick={onToggleDeveloper}
            title="Developer panel"
          >
            <Code2 size={15} />
          </button>

          {/* Phase 10 — AI panel */}
          <button
            className={`${styles.toolBtn} ${showAi ? styles.active : ''}`}
            onClick={onToggleAi}
            title="AI Diagrams"
          >
            <Sparkles size={15} />
          </button>

          <button
            className={`${styles.toolBtn} ${showComments ? styles.active : ''}`}
            onClick={onToggleComments}
            title="Comments"
          >
            <MessageSquare size={16} />
          </button>
        </>
      ),
    },
    {
      id: 'present',
      joined: true,
      render: () => (
        <button
          className={styles.toolBtn}
          onClick={onPresentation}
          title="Presentation mode"
        >
          <Presentation size={15} />
        </button>
      ),
    },
    {
      id: 'importExport',
      collapse: { icon: <Download size={15} /> },
      joined: true,
      render: () => (
        <>
          <button className={styles.toolBtn} onClick={onImport} title="Import diagram">
            <Upload size={15} />
          </button>
          <button className={styles.toolBtn} onClick={onExport} title="Export diagram">
            <Download size={15} />
          </button>
        </>
      ),
    },
  ];

  return (
    <div className={styles.toolbar} data-toolbar-root>
      {/* Left: main menu + mode tools + history */}
      <div className={styles.left}>
        <button
          className={styles.toolBtn}
          onClick={onBack}
          title="Back to Diagrams"
          aria-label="Back to Diagrams"
        >
          <ArrowLeft size={16} />
        </button>
        <DiagramHamburgerMenu
          onNew={onNewDiagram}
          onSave={onSave}
          format={format}
          onSaveAs={onSaveAs}
          onDuplicate={onDuplicate}
          onDeleteClick={onDeleteClick}
        />

        <div className={styles.divider} />
        <ToolbarItems editor="diagrams" region="start" overflow={false} tools={tools} divider={<div className={styles.divider} />} />
      </div>

      {/* Center: title */}
      <div className={styles.center}>
        <EditorDocIcon app="diagrams" />
        {titleEditing ? (
          <input
            autoFocus
            value={title}
            onChange={(e) => onTitleChange(e.target.value)}
            onBlur={onTitleBlur}
            onKeyDown={(e) => { if (e.key === 'Enter') onTitleBlur(); }}
            className={styles.titleInput}
          />
        ) : (
          <span className={styles.title} onClick={onTitleClick} title="Click to rename">
            {title}
          </span>
        )}
      </div>

      {/* Right: arrange, save, comments, presence */}
      <div className={styles.right}>
        <ToolbarItems editor="diagrams" region="end" tools={tools} divider={<div className={styles.divider} />} />

        <EditorSaveState state={isSaving ? 'saving' : 'saved'} />
        <ShareButton users={remoteUsers} onShare={onShare} data-tour="share" />

        <button
          className={styles.saveBtn}
          onClick={onSave}
          disabled={isSaving}
          title="Save (⌘S)"
        >
          <Save size={14} />
          {isSaving ? 'Saving…' : 'Save'}
        </button>
        <EditorShellActions />
      </div>
    </div>
  );
}