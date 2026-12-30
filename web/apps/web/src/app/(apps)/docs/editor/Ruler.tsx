'use client';

import React, { useId } from 'react';
import styles from './Ruler.module.css';

const RULER_THICKNESS = 20;   // horizontal ruler height
const V_RULER_THICKNESS = 28;  // vertical ruler width — wider to fit larger labels
const PX_PER_INCH = 96;
// Ticks at every 1/8 inch (12 px)
const TICKS_PER_INCH = 8;
const TICK_SPACING = PX_PER_INCH / TICKS_PER_INCH; // 12 px

function hTickHeight(idx: number): number {
  if (idx % TICKS_PER_INCH === 0) return 10;
  if (idx % 4 === 0) return 6;
  if (idx % 2 === 0) return 4;
  return 2;
}

// ── Horizontal ruler (top) ────────────────────────────────────────────────

export interface HorizontalRulerProps {
  pageWidthPx: number;
  marginLeftPx: number;
  marginRightPx: number;
}

export function HorizontalRuler({ pageWidthPx, marginLeftPx, marginRightPx }: HorizontalRulerProps) {
  const ticks: React.ReactNode[] = [];
  const total = Math.ceil(pageWidthPx / TICK_SPACING);

  for (let i = 0; i <= total; i++) {
    const x = i * TICK_SPACING;
    if (x > pageWidthPx) break;
    const h = hTickHeight(i);
    ticks.push(
      <line
        key={i}
        x1={x + 0.5} y1={RULER_THICKNESS - h}
        x2={x + 0.5} y2={RULER_THICKNESS}
        stroke="#9aa0a6"
        strokeWidth="0.75"
      />
    );
    if (i > 0 && i % TICKS_PER_INCH === 0) {
      ticks.push(
        <text
          key={`n${i}`}
          x={x}
          y={RULER_THICKNESS - 10}
          textAnchor="middle"
          fontSize="9"
          fontWeight="600"
          fill="#3c4043"
          fontFamily="Arial, sans-serif"
        >
          {i / TICKS_PER_INCH}
        </text>
      );
    }
  }

  return (
    <div className={styles.hRuler} style={{ width: pageWidthPx }}>
      {/* Margin zones */}
      <div className={styles.hMarginZone} style={{ left: 0, width: marginLeftPx }} />
      <div className={styles.hMarginZone} style={{ right: 0, width: marginRightPx }} />
      <svg width={pageWidthPx} height={RULER_THICKNESS} style={{ display: 'block', position: 'relative' }}>
        {ticks}
      </svg>
    </div>
  );
}

// ── Vertical ruler (side) ─────────────────────────────────────────────────

export interface VerticalRulerProps {
  pageHeightPx: number;
  marginTopPx: number;
  marginBottomPx: number;
  /** Blank space between two sheets — the ruler skips it, as the page does. */
  gapPx?: number;
  totalPages: number;
}

/**
 * One page's ruler, repeated down the whole document as a pattern. Drawn out, a long document's was
 * thousands of elements, and adding them was most of the wait for it to open.
 */
export const VerticalRuler = React.memo(function VerticalRuler({ pageHeightPx, marginTopPx, marginBottomPx, gapPx = 0, totalPages }: VerticalRulerProps) {
  const patternId = useId();
  const contentHeightPx = pageHeightPx - marginTopPx - marginBottomPx;
  const stride = pageHeightPx + gapPx;
  const totalHeight = totalPages * stride - gapPx;
  const ticks: React.ReactNode[] = [];

  // Text is centered at x=10, well clear of tick marks which start at x=18 (w=10)
  const TEXT_X = 10;

  for (let i = 0; i * TICK_SPACING <= pageHeightPx; i++) {
    const y = i * TICK_SPACING;
    const w = hTickHeight(i);

    ticks.push(
      <line
        key={i}
        x1={V_RULER_THICKNESS - w} y1={y + 0.5}
        x2={V_RULER_THICKNESS}     y2={y + 0.5}
        stroke="#9aa0a6"
        strokeWidth="0.75"
      />
    );

    if (i > 0 && i % TICKS_PER_INCH === 0) {
      ticks.push(
        <text
          key={`n${i}`}
          x={TEXT_X}
          y={y}
          textAnchor="middle"
          dominantBaseline="middle"
          fontSize="9"
          fontWeight="600"
          fill="#3c4043"
          fontFamily="Arial, sans-serif"
        >
          {i / TICKS_PER_INCH}
        </text>
      );
    }
  }

  return (
    <div className={styles.vRulerOuter} style={{ height: totalHeight }}>
      <svg width={V_RULER_THICKNESS} height={totalHeight} style={{ display: 'block' }}>
        <defs>
          <pattern id={patternId} patternUnits="userSpaceOnUse" width={V_RULER_THICKNESS} height={stride}>
            <rect y={0} width={V_RULER_THICKNESS} height={marginTopPx} fill="#e8eaed" />
            <rect y={marginTopPx} width={V_RULER_THICKNESS} height={contentHeightPx} fill="#ffffff" />
            <rect y={marginTopPx + contentHeightPx} width={V_RULER_THICKNESS} height={marginBottomPx} fill="#e8eaed" />
            {ticks}
          </pattern>
        </defs>
        <rect width={V_RULER_THICKNESS} height={totalHeight} fill={`url(#${patternId})`} />
      </svg>
    </div>
  );
});
