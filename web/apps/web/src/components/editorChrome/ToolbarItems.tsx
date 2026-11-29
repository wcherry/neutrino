'use client';

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { ChevronDown, ChevronRight, MoreHorizontal, SlidersHorizontal } from 'lucide-react';
import { useDismiss } from '@neutrino/commands';
import { EDITOR_TOOLBARS, useToolbarLayout, type EditorToolbarId } from '@/lib/editorToolbars';
import { CustomizeToolbarDialog } from './CustomizeToolbar';
import styles from './editorChrome.module.css';

/** One tool group as the editor draws it. */
export interface ToolDef {
  id: string;
  /** The group, or nothing when it does not apply right now (table tools outside a table). */
  render: () => React.ReactNode;
  /** Drawn straight after the group before it, with no divider — as the toolbar always drew it. */
  joined?: boolean;
  /**
   * A guided tour's name for the group (`data-tour`). It goes on the group's wrapper, which is
   * `display: contents`, so a tour measures it by what it holds; tucked into More tools, it is not
   * on screen and the step is left out.
   */
  tour?: string;
  /**
   * How the group folds into one button when the toolbar runs short of room (issue #57): the button
   * shows `icon` and opens a panel holding the group. A group without it never folds.
   */
  collapse?: {
    /** The one button's face. Show what the group is set to now where it can (the current alignment). */
    icon: React.ReactNode;
    /** What the panel holds, when it is not the group itself (one that draws its own divider). */
    panel?: () => React.ReactNode;
  };
}

/** The element a toolbar's room is measured on: the `[data-toolbar-root]`, or what the items are in. */
function toolbarOf(items: HTMLElement | null): HTMLElement | null {
  return items?.closest<HTMLElement>('[data-toolbar-root]') ?? items?.parentElement ?? null;
}

/**
 * Whether the toolbar holds more than it has room for. A bar that wraps is measured as if it did
 * not, by turning the wrap off for the measurement only (the browser lays out, nothing is drawn).
 */
function overflows(bar: HTMLElement, vertical: boolean): boolean {
  if (vertical) return bar.scrollHeight > bar.clientHeight + 1;
  const wrap = bar.style.flexWrap;
  bar.style.flexWrap = 'nowrap';
  const over = bar.scrollWidth > bar.clientWidth + 1;
  bar.style.flexWrap = wrap;
  return over;
}

/** Places a panel on <body> beside its button: to the right of a rail, below a bar. */
function placeBeside(button: HTMLElement, panel: HTMLElement, vertical: boolean, align: 'start' | 'end') {
  const at = button.getBoundingClientRect();
  const { width, height } = panel.getBoundingClientRect();
  const left = vertical ? at.right + 6 : align === 'end' ? at.right - width : at.left;
  const top = vertical ? at.top : at.bottom + 6;
  panel.style.left = `${Math.max(4, Math.min(left, window.innerWidth - width - 4))}px`;
  panel.style.top = `${Math.max(4, Math.min(top, window.innerHeight - height - 4))}px`;
}

/**
 * A tool group folded into one button. Its panel stays open while the group is used (B then I, say)
 * and closes on Escape or a click elsewhere — but not on a click in a popover the group opened
 * itself (a colour picker, the font sizes), which also lands on <body>, after the panel.
 */
function CollapsedTool({ label, icon, vertical, children }: { label: string; icon: React.ReactNode; vertical: boolean; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  useDismiss(() => setOpen(false), open);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (open && buttonRef.current && panelRef.current) placeBeside(buttonRef.current, panelRef.current, vertical, 'start');
  }, [open, vertical]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const panel = panelRef.current;
      const target = e.target as Node;
      if (!panel || panel.contains(target) || buttonRef.current?.contains(target)) return;
      let top: Node | null = target;
      while (top?.parentNode && top.parentNode !== document.body) top = top.parentNode;
      if (top && top.parentNode === document.body && panel.compareDocumentPosition(top) & Node.DOCUMENT_POSITION_FOLLOWING) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [open]);

  const Chevron = vertical ? ChevronRight : ChevronDown;
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={vertical ? `${styles.collapsedButton} ${styles.collapsedRail}` : styles.collapsedButton}
        title={label}
        aria-label={label}
        aria-haspopup="true"
        aria-expanded={open}
        // Keeps the editor's selection, as the toolbar's own popovers do.
        onMouseDown={e => e.preventDefault()}
        onClick={() => setOpen(v => !v)}
      >
        {icon}
        <Chevron size={10} aria-hidden="true" className={styles.collapsedChevron} />
      </button>
      {open && createPortal(
        <div
          ref={panelRef}
          className={`${styles.morePopover} ${styles.collapsedPanel}`}
          data-toolbar-menu
          role="group"
          aria-label={label}
          onMouseDown={e => {
            if (!(e.target as HTMLElement).closest('input, textarea, select')) e.preventDefault();
          }}
        >
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}

export interface ToolbarItemsProps {
  editor: EditorToolbarId;
  tools: ToolDef[];
  /** What separates two groups in this editor's toolbar. */
  divider: React.ReactNode;
  /** Only this region's tools, for a toolbar split around its title. */
  region?: 'start' | 'end';
  /**
   * Whether this instance holds the "More tools" menu (the last region does). That instance also
   * answers a right-click (Ctrl-click on a Mac) anywhere on the toolbar.
   */
  overflow?: boolean;
  /** A vertical tool rail rather than a row. */
  vertical?: boolean;
}

/**
 * The tool groups of an editor's toolbar in the user's order (U10), with the hidden ones in a
 * "More tools" menu and a caption under each when labels are on. Right-click (or Ctrl-click) anywhere
 * on the toolbar for "Customize toolbar…" — on a tool, a gap between groups or the empty end of the
 * bar. With nothing customized this draws exactly what the toolbar drew before.
 *
 * The toolbar is the nearest `[data-toolbar-root]` ancestor, or else the element this is drawn in.
 * Text fields keep the browser's own menu, for paste.
 *
 * When the toolbar runs short of room it gives way a step at a time, measured, only as far as it has
 * to (issue #57): first its drop-downs and fields narrow, then its groups fold into one button each,
 * from the far end of the bar (the bottom of a rail) back. Past that a bar wraps, as it always did.
 * It measures the toolbar itself, so a side panel opening takes room as a narrower window does.
 */
export function ToolbarItems({ editor, tools, divider, region, overflow = true, vertical = false }: ToolbarItemsProps) {
  const layout = useToolbarLayout(editor);
  const catalog = EDITOR_TOOLBARS[editor].tools;
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [customizing, setCustomizing] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  useDismiss(() => setMenu(null), menu !== null);
  useDismiss(() => setMoreOpen(false), moreOpen);
  const itemsRef = useRef<HTMLDivElement>(null);
  // How far the toolbar has given way: 0 is everything at full size, 1 narrows the fields, and each
  // step after folds one more group.
  const [fit, setFit] = useState(0);

  // The items are `display: contents`, so the gaps and the rest of the bar belong to the toolbar
  // element itself: listen there.
  useEffect(() => {
    const items = itemsRef.current;
    const bar = overflow ? (items?.closest<HTMLElement>('[data-toolbar-root]') ?? items?.parentElement) : null;
    if (!bar) return;
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('[data-toolbar-menu], input, textarea, [contenteditable]:not([contenteditable="false"])')) return;
      e.preventDefault();
      setMenu({ x: e.clientX, y: e.clientY });
    };
    bar.addEventListener('contextmenu', onContextMenu);
    return () => bar.removeEventListener('contextmenu', onContextMenu);
  }, [overflow]);

  // A click near the right or bottom edge of the window would put the menu partly off it.
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el || !menu) return;
    const { width, height } = el.getBoundingClientRect();
    el.style.left = `${Math.max(4, Math.min(menu.x, window.innerWidth - width - 4))}px`;
    el.style.top = `${Math.max(4, Math.min(menu.y, window.innerHeight - height - 4))}px`;
  }, [menu]);

  // "More tools" opens beside its button (to the right of a rail, below a bar), on <body> like the
  // menu: a tool rail scrolls, and a panel drawn inside it was clipped and scrolled the rail away.
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const morePanelRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const button = moreButtonRef.current;
    const panel = morePanelRef.current;
    if (!moreOpen || !button || !panel) return;
    placeBeside(button, panel, vertical, 'end');
  }, [moreOpen, vertical]);
  useEffect(() => {
    if (!moreOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!morePanelRef.current?.contains(target) && !moreButtonRef.current?.contains(target)) setMoreOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [moreOpen]);

  const byId = new Map(tools.map(t => [t.id, t]));
  const captionOf = (id: string) => catalog.find(t => t.id === id)?.caption ?? id;
  const inRegion = (id: string) => !region || catalog.find(t => t.id === id)?.region === region;

  // What this region draws, in order, before any folding.
  const drawn: { id: string; tool: ToolDef; body: React.ReactNode }[] = [];
  const tucked: { id: string; body: React.ReactNode }[] = [];
  for (const id of layout.order) {
    const tool = byId.get(id);
    if (!tool) continue;
    if (layout.hidden.has(id)) {
      if (overflow) {
        const body = tool.render();
        if (body != null && body !== false) tucked.push({ id, body });
      }
      continue;
    }
    if (!inRegion(id)) continue;
    const body = tool.render();
    if (body == null || body === false) continue;
    drawn.push({ id, tool, body });
  }

  // The groups that can fold, the one at the far end first.
  const foldable = drawn.filter(d => d.tool.collapse).map(d => d.id).reverse();
  const maxFit = 1 + foldable.length;
  const folded = new Set(foldable.slice(0, Math.max(0, fit - 1)));

  const shown: React.ReactNode[] = [];
  for (const { id, tool, body } of drawn) {
    const fold = folded.has(id) ? tool.collapse : undefined;
    // A folded group that drew its own divider (`joined`) has it back from the toolbar.
    if (shown.length > 0 && (!tool.joined || (fold && tool.collapse?.panel))) {
      shown.push(<React.Fragment key={`${id}:divider`}>{divider}</React.Fragment>);
    }
    const face = fold ? (
      <CollapsedTool label={captionOf(id)} icon={fold.icon} vertical={vertical}>
        {fold.panel ? fold.panel() : body}
      </CollapsedTool>
    ) : body;
    shown.push(
      <span key={id} data-tool={id} data-tour={fold ? undefined : tool.tour} data-folded={fold ? '' : undefined} className={layout.labels ? styles.toolLabelled : styles.tool}>
        {layout.labels ? <span className={styles.toolBody}>{face}</span> : face}
        {layout.labels && <span className={styles.toolCaption}>{captionOf(id)}</span>}
      </span>,
    );
  }

  // Measured when the toolbar's make-up changes, not on every render (Docs redraws its toolbar on
  // every keystroke): start again from full size when what the region draws changes (a table's
  // tools come and go), else take one more step while the toolbar still overflows. It runs before
  // the browser paints, so the toolbar is never seen overflowing.
  const drawnKey = `${drawn.map(d => d.id).join(' ')}|${layout.labels}`;
  const lastKey = useRef(drawnKey);
  useLayoutEffect(() => {
    if (lastKey.current !== drawnKey) {
      lastKey.current = drawnKey;
      setFit(0);
      return;
    }
    const bar = toolbarOf(itemsRef.current);
    if (bar && fit < maxFit && overflows(bar, vertical)) setFit(f => Math.min(f + 1, maxFit));
  }, [drawnKey, fit, maxFit, vertical]);

  // The toolbar growing starts again from full size; shrinking steps on from where it is.
  const fitRef = useRef({ fit, maxFit });
  fitRef.current = { fit, maxFit };
  useEffect(() => {
    const bar = toolbarOf(itemsRef.current);
    if (!bar || typeof ResizeObserver === 'undefined') return;
    // Only the length along the toolbar: folding changes how tall a wrapping bar is.
    const length = () => (vertical ? bar.clientHeight : bar.clientWidth);
    let last = length();
    const observer = new ResizeObserver(() => {
      const now = length();
      if (now === last) return;
      const grew = now > last;
      last = now;
      if (grew) flushSync(() => setFit(0));
      else if (fitRef.current.fit < fitRef.current.maxFit && overflows(bar, vertical)) flushSync(() => setFit(f => f + 1));
    });
    observer.observe(bar);
    return () => observer.disconnect();
  }, [vertical]);

  return (
    <div
      ref={itemsRef}
      className={[styles.toolItems, vertical && styles.vertical, fit >= 1 && styles.compact].filter(Boolean).join(' ')}
      data-toolbar-fit={fit > 0 ? fit : undefined}
    >
      {shown}
      {overflow && tucked.length > 0 && (
        <>
          {shown.length > 0 && divider}
          <button
            ref={moreButtonRef}
            type="button"
            className={styles.moreButton}
            title="More tools"
            aria-label="More tools"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen(v => !v)}
          >
            <MoreHorizontal size={15} />
          </button>
          {moreOpen && createPortal(
            <div ref={morePanelRef} className={`${styles.morePopover} ${styles.morePanel}`} data-toolbar-menu role="group" aria-label="More tools">
              {tucked.map(({ id, body }) => (
                <div key={id} className={styles.moreRow} data-tool={id}>
                  <span className={styles.moreCaption}>{captionOf(id)}</span>
                  <span className={styles.moreTools}>{body}</span>
                </div>
              ))}
              <button
                type="button"
                className={styles.moreCustomize}
                onClick={() => {
                  setMoreOpen(false);
                  setCustomizing(true);
                }}
              >
                <SlidersHorizontal size={13} aria-hidden="true" /> Customize toolbar…
              </button>
            </div>,
            document.body,
          )}
        </>
      )}
      {/* On <body>: a toolbar's glass `backdrop-filter` makes it the containing block of a fixed
          descendant, which put the menu far from the pointer, and stops the menu's own glass
          blurring anything. */}
      {menu && createPortal(
        <>
          <div className={styles.menuScrim} data-toolbar-menu onMouseDown={() => setMenu(null)} onContextMenu={e => { e.preventDefault(); setMenu(null); }} />
          <div ref={menuRef} className={styles.contextMenu} data-toolbar-menu role="menu" style={{ left: menu.x, top: menu.y }}>
            <button
              type="button"
              role="menuitem"
              className={styles.contextItem}
              autoFocus
              onClick={() => {
                setMenu(null);
                setCustomizing(true);
              }}
            >
              <SlidersHorizontal size={13} aria-hidden="true" /> Customize toolbar…
            </button>
          </div>
        </>,
        document.body,
      )}
      <CustomizeToolbarDialog editor={editor} open={customizing} onClose={() => setCustomizing(false)} />
    </div>
  );
}
