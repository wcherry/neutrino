'use client';

import React, { useState, useEffect, useRef } from 'react';
import { Menu, ChevronRight } from 'lucide-react';
import { focusFirstItem, useDismiss } from '@neutrino/commands';
import styles from './HamburgerMenu.module.css';

// ── Menu item types ───────────────────────────────────────────────────────

export type HamburgerMenuItem =
  | { kind: 'action';   label: string; shortcut?: string; disabled?: boolean; danger?: boolean; action: () => void }
  | { kind: 'separator' }
  | { kind: 'submenu';  label: string; items: HamburgerMenuItem[] };

// ── Recursive panel item ──────────────────────────────────────────────────

function PanelItem({ item, onClose }: { item: HamburgerMenuItem; onClose: () => void }) {
  const [subOpen, setSubOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  /** Opened with a key, so the focus follows into it. */
  const byKey = useRef(false);

  useEffect(() => {
    if (subOpen && byKey.current && subRef.current) focusFirstItem(subRef.current);
    byKey.current = false;
  }, [subOpen]);

  if (item.kind === 'separator') {
    return <div className={styles.sep} />;
  }

  if (item.kind === 'submenu') {
    return (
      <div
        ref={rowRef}
        className={`${styles.item} ${styles.hasSubmenu}`}
        role="menuitem"
        tabIndex={-1}
        aria-label={item.label}
        aria-haspopup="menu"
        aria-expanded={subOpen}
        onClick={(e) => { if (!subRef.current?.contains(e.target as Node)) setSubOpen(true); }}
        onKeyDown={(e) => {
          const inside = !!subRef.current?.contains(e.target as Node);
          if (!inside && (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ')) {
            byKey.current = true;
            if (subOpen && subRef.current) focusFirstItem(subRef.current);
            setSubOpen(true);
          } else if (inside && e.key === 'ArrowLeft') {
            setSubOpen(false);
            rowRef.current?.focus();
          } else return;
          e.preventDefault();
          e.stopPropagation();
        }}
        onMouseEnter={() => setSubOpen(true)}
        onMouseLeave={() => setSubOpen(false)}
      >
        <span>{item.label}</span>
        <ChevronRight size={13} className={styles.submenuArrow} />
        {subOpen && (
          <div ref={subRef} className={styles.submenuPanel} role="menu" aria-label={item.label}>
            {item.items.map((child, i) => (
              <PanelItem key={i} item={child} onClose={onClose} />
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      role="menuitem"
      className={`${styles.item}${item.danger ? ` ${styles.danger}` : ''}`}
      disabled={item.disabled}
      onClick={() => { item.action(); onClose(); }}
    >
      <span>{item.label}</span>
      {item.shortcut && <span className={styles.shortcut}>{item.shortcut}</span>}
    </button>
  );
}

// ── HamburgerMenu ─────────────────────────────────────────────────────────

export interface HamburgerMenuProps {
  items: HamburgerMenuItem[];
  /** A guided tour's name for the menu's button. */
  'data-tour'?: string;
}

export function HamburgerMenu({ items, 'data-tour': tour }: HamburgerMenuProps) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  const close = () => setOpen(false);
  useDismiss(close, open);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  return (
    <div ref={wrapperRef} className={styles.wrapper}>
      <button
        className={`${styles.btn}${open ? ` ${styles.btnOpen}` : ''}`}
        onClick={() => setOpen(v => !v)}
        title="Menu"
        aria-label="Open menu"
        aria-expanded={open}
        aria-haspopup="menu"
        data-tour={tour}
      >
        <Menu size={18} />
      </button>

      {open && (
        <div className={styles.panel} role="menu" aria-label="Menu">
          {items.map((item, i) => (
            <PanelItem key={i} item={item} onClose={close} />
          ))}
        </div>
      )}
    </div>
  );
}
