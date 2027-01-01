'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { ColorPicker } from './ColorPicker';
import { ColorPickerPopover } from './ColorPickerPopover';
import styles from './FillPicker.module.css';
import { StoredImage } from '../display/StoredImage';

// ── Public types ──────────────────────────────────────────────────────────────

export type Background =
  | { type: 'color'; value: string }
  | { type: 'gradient'; value: string }
  | { type: 'image'; value: string; objectFit?: 'cover' | 'contain' | 'fill' };

export interface BackgroundTheme {
  primaryColor: string;
  backgroundColor: string;
  accentColor: string;
}

export interface DriveImageItem {
  id: string;
  name: string;
  /** Direct URL to the image (used as the fill value). */
  url: string;
  thumbnailUrl?: string;
}

/** An image the user picked, before it has been turned into a stored value. */
export type FillImageChoice =
  | { kind: 'drive'; item: DriveImageItem }
  | { kind: 'file'; file: File }
  | { kind: 'url'; url: string };

export interface FillPickerProps {
  background: Background;
  onChange: (bg: Background) => void;
  theme?: BackgroundTheme;
  /** localStorage key for user-saved gradient presets (default: 'neutrino:bg:gradientPresets') */
  presetsKey?: string;
  /**
   * The user's saved presets, owned by the caller — pass with `onPresetsChange` to store them
   * somewhere other than this browser (the app keeps them in the synced preference vault). Without
   * these, the picker keeps them itself under `presetsKey`, as it always did. `@neutrino/ui` has no
   * API dependency, so it takes its storage through props like `ImagePickerDialog` does.
   */
  presets?: string[];
  onPresetsChange?: (presets: string[]) => void;
  /**
   * Presets other people share with this user — a team's library (customization roadmap T4) —
   * shown after the user's own, one row per source. Read-only: applying one is the same as
   * applying a saved preset; removing or editing it is its owner's business.
   */
  sharedPresets?: { label: string; presets: string[] }[];
  /** Label shown on the trigger button (default: 'BG') */
  triggerLabel?: string;
  /**
   * Lets the Color tab pick a translucent colour, stored as `#rrggbbaa`.
   *
   * Off by default: a slide or a canvas background sits on nothing, so its
   * alpha has nowhere to show. A shape fill has the diagram behind it.
   */
  showAlpha?: boolean;
  /** If provided, a Drive source tab appears in the image picker. Called when the Drive tab is first opened. */
  onFetchDriveImages?: () => Promise<DriveImageItem[]>;
  /**
   * Turns a picked image into the value stored on the background, for callers
   * that persist images by reference rather than by value — it is where an
   * upload happens, so it may be slow and may fail.
   *
   * Without it the picker stores what it has directly: a data URL for a local
   * file, the address as typed for a URL, the file's URL for a Drive image.
   */
  onStoreImage?: (choice: FillImageChoice) => Promise<string>;
  /**
   * Resolves a stored value for display. Needed when `onStoreImage` returns
   * something that isn't itself loadable by the browser.
   */
  onResolveImageValue?: (value: string) => Promise<string>;
}

/** True for a value the browser can put straight in a `url()`. */
function isDisplayableUrl(value: string): boolean {
  return /^(https?:|data:|blob:)/.test(value);
}

// ── Gradient model ────────────────────────────────────────────────────────────

interface GradientStop { color: string; position: number; }
interface GradientConfig { type: 'linear' | 'radial'; angle: number; stops: GradientStop[]; }

// ── CSS gradient parser ───────────────────────────────────────────────────────

function splitArgs(s: string): string[] {
  const out: string[] = []; let depth = 0, cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const DIR_TO_ANGLE: Record<string, number> = {
  'to top': 0, 'to top right': 45, 'to right': 90, 'to bottom right': 135,
  'to bottom': 180, 'to bottom left': 225, 'to left': 270, 'to top left': 315,
};

function parseGradient(css: string): GradientConfig | null {
  const lin = css.match(/^linear-gradient\((.+)\)$/is);
  const rad = css.match(/^radial-gradient\((.+)\)$/is);

  const extractStops = (parts: string[], startIdx: number): GradientStop[] => {
    const raw = parts.slice(startIdx).map((s) => {
      s = s.trim();
      const p = s.split(/\s+/);
      if (!/^#[0-9a-fA-F]{3,8}$/.test(p[0])) return null;
      const pct = p[1]?.match(/^(\d+(?:\.\d+)?)%$/);
      return { color: p[0], position: pct ? parseFloat(pct[1]) : -1 } as GradientStop;
    }).filter((x): x is GradientStop => x !== null);
    return raw.map((s, i) => ({
      ...s,
      position: s.position >= 0 ? s.position : Math.round(i * 100 / Math.max(1, raw.length - 1)),
    }));
  };

  if (lin) {
    const parts = splitArgs(lin[1]);
    let angle = 135, startIdx = 0;
    const first = parts[0]?.trim() ?? '';
    const deg = first.match(/^(-?\d+(?:\.\d+)?)deg$/i);
    if (deg) { angle = parseFloat(deg[1]); startIdx = 1; }
    else if (/^to\s+/i.test(first)) { angle = DIR_TO_ANGLE[first.toLowerCase().trim()] ?? 135; startIdx = 1; }
    const stops = extractStops(parts, startIdx);
    return stops.length >= 2 ? { type: 'linear', angle, stops } : null;
  }

  if (rad) {
    const parts = splitArgs(rad[1]);
    const startIdx = /^#/.test(parts[0]?.trim() ?? '') ? 0 : 1;
    const stops = extractStops(parts, startIdx);
    return stops.length >= 2 ? { type: 'radial', angle: 0, stops } : null;
  }

  return null;
}

function buildGradient({ type, angle, stops }: GradientConfig): string {
  const s = stops.map((stop) => `${stop.color} ${Math.round(stop.position)}%`).join(', ');
  return type === 'linear'
    ? `linear-gradient(${Math.round(angle)}deg, ${s})`
    : `radial-gradient(circle, ${s})`;
}

// ── Theme-derived presets ─────────────────────────────────────────────────────

function makeThemePresets(theme: BackgroundTheme): string[] {
  const { primaryColor: p, backgroundColor: b, accentColor: a } = theme;
  return [
    `linear-gradient(135deg, ${p} 0%, ${b} 100%)`,
    `linear-gradient(135deg, ${p} 0%, ${a} 100%)`,
    `linear-gradient(135deg, ${a} 0%, ${b} 100%)`,
    `radial-gradient(circle, ${p} 0%, ${b} 100%)`,
    `linear-gradient(180deg, ${p} 0%, ${a} 50%, ${b} 100%)`,
    `linear-gradient(135deg, ${b} 0%, ${a} 50%, ${p} 100%)`,
  ];
}

// ── Direction compass grid ────────────────────────────────────────────────────

const COMPASS = [
  { angle: 315, label: '↖' }, { angle: 0,   label: '↑' }, { angle: 45,  label: '↗' },
  { angle: 270, label: '←' }, { angle: -1,  label: '' },  { angle: 90,  label: '→' },
  { angle: 225, label: '↙' }, { angle: 180, label: '↓' }, { angle: 135, label: '↘' },
];

// ── Preset gradients ──────────────────────────────────────────────────────────

const PRESET_GRADIENTS = [
  'linear-gradient(135deg, #0f0c29 0%, #302b63 50%, #24243e 100%)',
  'linear-gradient(160deg, #1a1a2e 0%, #16213e 50%, #0f3460 100%)',
  'linear-gradient(135deg, #0d0221 0%, #0d3b2e 50%, #064e3b 100%)',
  'linear-gradient(135deg, #1a0000 0%, #4a1010 50%, #7c2020 100%)',
  'linear-gradient(135deg, #2d1b2e 0%, #4a1942 50%, #3d0f26 100%)',
  'linear-gradient(135deg, #1a2f20 0%, #2d4a35 50%, #1f3d28 100%)',
  'linear-gradient(135deg, #1a0a00 0%, #7c2d12 45%, #c2410c 100%)',
  'linear-gradient(160deg, #0a1628 0%, #0f2744 50%, #1e3a5f 100%)',
  'linear-gradient(135deg, #050010 0%, #1a0533 45%, #0d001f 100%)',
  'linear-gradient(135deg, #160800 0%, #451a03 50%, #78350f 100%)',
  'linear-gradient(160deg, #e0f7ff 0%, #bae6fd 50%, #7dd3fc 100%)',
  'linear-gradient(135deg, #04000f 0%, #180033 35%, #0d0525 65%, #1a0040 100%)',
  'linear-gradient(135deg, #667eea 0%, #764ba2 100%)',
  'linear-gradient(135deg, #f093fb 0%, #f5576c 100%)',
  'linear-gradient(135deg, #4facfe 0%, #00f2fe 100%)',
  'linear-gradient(135deg, #43e97b 0%, #38f9d7 100%)',
  'linear-gradient(135deg, #fa709a 0%, #fee140 100%)',
  'linear-gradient(135deg, #a18cd1 0%, #fbc2eb 100%)',
];

// ── Preview helper ────────────────────────────────────────────────────────────

function bgPreviewStyle(bg: Background, resolvedImage?: string | null): React.CSSProperties {
  if (bg.type === 'image') {
    const src = resolvedImage ?? bg.value;
    return { backgroundImage: `url(${src})`, backgroundSize: 'cover', backgroundPosition: 'center' };
  }
  return { background: bg.value };
}

// ── User presets (localStorage) ───────────────────────────────────────────────

function loadUserPresets(key: string): string[] {
  try { return JSON.parse(localStorage.getItem(key) ?? '[]'); } catch { return []; }
}

function persistUserPresets(key: string, presets: string[]): void {
  try { localStorage.setItem(key, JSON.stringify(presets)); } catch { /* noop */ }
}

// ── Default config ────────────────────────────────────────────────────────────

const DEFAULT_CONFIG: GradientConfig = {
  type: 'linear', angle: 135,
  stops: [{ color: '#667eea', position: 0 }, { color: '#764ba2', position: 100 }],
};

// ── Component ─────────────────────────────────────────────────────────────────

export function FillPicker({
  background,
  onChange,
  theme,
  presetsKey,
  presets: controlledPresets,
  onPresetsChange,
  sharedPresets,
  triggerLabel,
  showAlpha,
  onFetchDriveImages,
  onStoreImage,
  onResolveImageValue,
}: FillPickerProps) {
  const resolvedPresetsKey = presetsKey ?? 'neutrino:bg:gradientPresets';

  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'color' | 'gradient' | 'image'>(
    background.type === 'gradient' ? 'gradient' : background.type === 'image' ? 'image' : 'color',
  );
  const [imageSource, setImageSource] = useState<'url' | 'local' | 'drive'>('url');
  const [imageUrl, setImageUrl] = useState(
    background.type === 'image' && isDisplayableUrl(background.value) ? background.value : '',
  );
  // Which Drive image is highlighted. Tracked rather than derived from
  // `background.value`, which is no longer the file's URL when the caller
  // stores images by reference.
  const [selectedDriveId, setSelectedDriveId] = useState<string | null>(null);
  const [storing, setStoring] = useState(false);
  const [storeError, setStoreError] = useState<string | null>(null);
  const [resolvedImage, setResolvedImage] = useState<string | null>(null);
  const [driveFiles, setDriveFiles] = useState<DriveImageItem[]>([]);
  const [driveLoading, setDriveLoading] = useState(false);
  const [driveError, setDriveError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [gradConfig, setGradConfig] = useState<GradientConfig>(() =>
    background.type === 'gradient' ? (parseGradient(background.value) ?? DEFAULT_CONFIG) : DEFAULT_CONFIG,
  );
  const [ownPresets, setOwnPresets] = useState<string[]>([]);
  const controlled = controlledPresets !== undefined;
  const userPresets = controlled ? controlledPresets : ownPresets;
  const setUserPresets = (next: string[]) => {
    if (controlled) onPresetsChange?.(next);
    else setOwnPresets(next);
  };
  const [popoverStyle, setPopoverStyle] = useState<React.CSSProperties>({ visibility: 'hidden' });
  const lastCssRef = useRef(background.type === 'gradient' ? background.value : '');
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!controlled) setOwnPresets(loadUserPresets(resolvedPresetsKey));
  }, [resolvedPresetsKey, controlled]);

  // A stored image value isn't necessarily loadable — a caller that persists
  // references hands back something only it can resolve.
  useEffect(() => {
    if (background.type !== 'image') { setResolvedImage(null); return; }
    if (isDisplayableUrl(background.value) || !onResolveImageValue) {
      setResolvedImage(null);
      return;
    }
    let cancelled = false;
    onResolveImageValue(background.value)
      .then((url) => { if (!cancelled) setResolvedImage(url); })
      .catch(() => { if (!cancelled) setResolvedImage(null); });
    return () => { cancelled = true; };
  }, [background, onResolveImageValue]);

  useEffect(() => {
    if (!open) { setPopoverStyle({ visibility: 'hidden' }); return; }
    if (!wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const popoverWidth = 280;
    const popoverHeight = 500;
    const alignRight = rect.left + popoverWidth > vw;
    const openAbove = rect.bottom + popoverHeight > vh && rect.top > popoverHeight;
    setPopoverStyle({
      ...(alignRight ? { right: vw - rect.right, left: 'auto' } : { left: rect.left, right: 'auto' }),
      ...(openAbove ? { bottom: vh - rect.top + 4, top: 'auto' } : { top: rect.bottom + 4, bottom: 'auto' }),
    });
  }, [open]);

  useEffect(() => {
    if (background.type !== 'gradient' || background.value === lastCssRef.current) return;
    const parsed = parseGradient(background.value);
    if (parsed) { setGradConfig(parsed); lastCssRef.current = background.value; }
  }, [background]);

  useEffect(() => {
    function handle(e: MouseEvent) {
      const target = e.target as Node;
      if (wrapRef.current?.contains(target)) return;
      // Don't close if the click is inside a ColorPickerPopover portal
      if ((target as HTMLElement).closest?.('[data-color-picker-portal]')) return;
      setOpen(false);
    }
    document.addEventListener('mousedown', handle);
    return () => document.removeEventListener('mousedown', handle);
  }, []);

  async function openDriveSource() {
    if (!onFetchDriveImages || driveFiles.length > 0 || driveLoading) return;
    setDriveLoading(true);
    setDriveError(null);
    try {
      const items = await onFetchDriveImages();
      setDriveFiles(items);
    } catch {
      setDriveError('Failed to load Drive images.');
    } finally {
      setDriveLoading(false);
    }
  }

  async function applyImage(choice: FillImageChoice, directValue: string) {
    if (!onStoreImage) {
      onChange({ type: 'image', value: directValue, objectFit: 'cover' });
      return;
    }
    setStoring(true);
    setStoreError(null);
    try {
      onChange({ type: 'image', value: await onStoreImage(choice), objectFit: 'cover' });
    } catch (e) {
      setStoreError(e instanceof Error ? e.message : 'Could not save that image.');
    } finally {
      setStoring(false);
    }
  }

  function applyConfig(cfg: GradientConfig) {
    const css = buildGradient(cfg);
    lastCssRef.current = css;
    setGradConfig(cfg);
    onChange({ type: 'gradient', value: css });
  }

  function applyPreset(css: string) {
    lastCssRef.current = css;
    const parsed = parseGradient(css);
    if (parsed) setGradConfig(parsed);
    onChange({ type: 'gradient', value: css });
  }

  const handleFileUpload = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    // Reset so the same file can be re-uploaded if needed
    e.target.value = '';

    if (onStoreImage) {
      setSelectedDriveId(null);
      void applyImage({ kind: 'file', file }, '');
      return;
    }

    const reader = new FileReader();
    reader.onload = (ev) => {
      const dataUrl = ev.target?.result as string;
      if (!dataUrl) return;
      setImageUrl(dataUrl);
      onChange({ type: 'image', value: dataUrl, objectFit: 'cover' });
    };
    reader.readAsDataURL(file);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onChange, onStoreImage]);

  function savePreset() {
    const css = buildGradient(gradConfig);
    const updated = [css, ...userPresets.filter((p) => p !== css)].slice(0, 12);
    setUserPresets(updated);
    if (!controlled) persistUserPresets(resolvedPresetsKey, updated);
  }

  function removePreset(idx: number) {
    const updated = userPresets.filter((_, i) => i !== idx);
    setUserPresets(updated);
    if (!controlled) persistUserPresets(resolvedPresetsKey, updated);
  }

  function addStop() {
    if (gradConfig.stops.length >= 6) return;
    const midColor = gradConfig.stops[Math.floor(gradConfig.stops.length / 2)]?.color ?? '#ffffff';
    const stops = [...gradConfig.stops, { color: midColor, position: 50 }]
      .sort((a, b) => a.position - b.position);
    applyConfig({ ...gradConfig, stops });
  }

  function removeStop(idx: number) {
    if (gradConfig.stops.length <= 2) return;
    applyConfig({ ...gradConfig, stops: gradConfig.stops.filter((_, i) => i !== idx) });
  }

  function updateStopColor(idx: number, color: string) {
    applyConfig({ ...gradConfig, stops: gradConfig.stops.map((s, i) => i === idx ? { ...s, color } : s) });
  }

  function updateStopPosition(idx: number, position: number) {
    applyConfig({
      ...gradConfig,
      stops: gradConfig.stops.map((s, i) => i === idx ? { ...s, position: Math.max(0, Math.min(100, position)) } : s),
    });
  }

  const themePres = theme ? makeThemePresets(theme) : PRESET_GRADIENTS.slice(0, 6);
  const currentCss = buildGradient(gradConfig);

  const isCompact = triggerLabel === '';

  return (
    <div ref={wrapRef} className={styles.bgPickerWrap}>
      <button
        className={isCompact ? styles.bgPickerTriggerCompact : styles.bgPickerTrigger}
        style={isCompact ? bgPreviewStyle(background, resolvedImage) : undefined}
        onClick={() => setOpen((v) => !v)}
        title="Fill"
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        {!isCompact && (
          <>
            <span className={styles.bgPickerSwatch} style={bgPreviewStyle(background, resolvedImage)} />
            {triggerLabel ?? 'BG'}
          </>
        )}
      </button>

      {open && (
        <div className={styles.bgPickerPopover} style={popoverStyle}>
          <div className={styles.bgPickerTabStrip}>
            {(['color', 'gradient', 'image'] as const).map((t) => (
              <button
                key={t}
                className={`${styles.bgPickerTab} ${tab === t ? styles.bgPickerTabActive : ''}`}
                onClick={() => setTab(t)}
              >
                {t === 'color' ? 'Color' : t === 'gradient' ? 'Gradient' : 'Image'}
              </button>
            ))}
          </div>

          <div className={styles.bgPickerBody}>
            {tab === 'color' && (
              <ColorPicker
                value={background.type === 'color' ? background.value : '#ffffff'}
                onChange={(val) => onChange({ type: 'color', value: val })}
                showAlpha={showAlpha}
                flat
              />
            )}

            {tab === 'gradient' && (
              <div className={styles.gradientEditor}>

                {/* ── Theme presets ───────────────────────────────────── */}
                <span className={styles.gradSectionLabel}>Theme</span>
                <div className={styles.gradPresetRow}>
                  {themePres.map((g, i) => (
                    <button
                      key={i}
                      className={`${styles.gradPresetSwatch} ${background.type === 'gradient' && background.value === g ? styles.gradPresetSwatchActive : ''}`}
                      style={{ background: g }}
                      onClick={() => applyPreset(g)}
                      title={g}
                    />
                  ))}
                </div>

                {/* ── User (saved) presets ────────────────────────────── */}
                <div className={styles.gradUserHeader}>
                  <span className={styles.gradSectionLabel}>Saved</span>
                  <button className={styles.gradSmallBtn} onClick={savePreset} title="Save current gradient as preset">
                    + Save
                  </button>
                </div>
                {userPresets.length > 0 ? (
                  <div className={styles.gradPresetRow}>
                    {userPresets.map((g, i) => (
                      <div key={i} className={styles.gradUserSwatchWrap}>
                        <button
                          className={`${styles.gradPresetSwatch} ${background.type === 'gradient' && background.value === g ? styles.gradPresetSwatchActive : ''}`}
                          style={{ background: g }}
                          onClick={() => applyPreset(g)}
                          title="Apply"
                        />
                        <button className={styles.gradUserRemove} onClick={() => removePreset(i)} title="Remove">×</button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className={styles.gradEmptyNote}>No saved gradients yet.</p>
                )}

                {sharedPresets?.filter((group) => group.presets.length > 0).map((group) => (
                  <div key={group.label}>
                    <div className={styles.gradUserHeader}>
                      <span className={styles.gradSectionLabel}>{group.label}</span>
                    </div>
                    <div className={styles.gradPresetRow} role="group" aria-label={group.label}>
                      {group.presets.map((g, i) => (
                        <button
                          key={i}
                          className={`${styles.gradPresetSwatch} ${background.type === 'gradient' && background.value === g ? styles.gradPresetSwatchActive : ''}`}
                          style={{ background: g }}
                          onClick={() => applyPreset(g)}
                          title="Apply"
                        />
                      ))}
                    </div>
                  </div>
                ))}

                <div className={styles.gradDivider} />

                {/* ── Type toggle ─────────────────────────────────────── */}
                <div className={styles.gradTypeRow}>
                  {(['linear', 'radial'] as const).map((t) => (
                    <button
                      key={t}
                      className={`${styles.gradTypeBtn} ${gradConfig.type === t ? styles.gradTypeBtnActive : ''}`}
                      onClick={() => applyConfig({ ...gradConfig, type: t })}
                    >
                      {t === 'linear' ? 'Linear' : 'Radial'}
                    </button>
                  ))}
                </div>

                {/* ── Direction compass (linear only) ─────────────────── */}
                {gradConfig.type === 'linear' && (
                  <div className={styles.gradDirWrap}>
                    <div className={styles.gradDirGrid}>
                      {COMPASS.map((d, i) =>
                        d.angle < 0 ? (
                          <div key={i} className={styles.gradDirCenter} />
                        ) : (
                          <button
                            key={i}
                            className={`${styles.gradDirBtn} ${gradConfig.angle === d.angle ? styles.gradDirBtnActive : ''}`}
                            onClick={() => applyConfig({ ...gradConfig, angle: d.angle })}
                            title={`${d.angle}°`}
                          >
                            {d.label}
                          </button>
                        ),
                      )}
                    </div>
                    <div className={styles.gradAngleSide}>
                      <input
                        type="number"
                        className={styles.gradAngleInput}
                        min={0}
                        max={359}
                        value={Math.round(gradConfig.angle)}
                        onChange={(e) => {
                          const v = parseInt(e.target.value);
                          if (!isNaN(v)) applyConfig({ ...gradConfig, angle: ((v % 360) + 360) % 360 });
                        }}
                        title="Angle in degrees"
                      />
                      <span className={styles.gradAngleDeg}>°</span>
                    </div>
                  </div>
                )}

                <div className={styles.gradDivider} />

                {/* ── Color stops ─────────────────────────────────────── */}
                <div className={styles.gradStopsHeader}>
                  <span className={styles.gradSectionLabel}>Stops</span>
                  <button
                    className={styles.gradSmallBtn}
                    onClick={addStop}
                    disabled={gradConfig.stops.length >= 6}
                    title="Add color stop"
                  >
                    + Add
                  </button>
                </div>
                {gradConfig.stops.map((stop, idx) => (
                  <div key={idx} className={styles.gradStopRow}>
                    <ColorPickerPopover
                      color={stop.color}
                      onChange={(color) => updateStopColor(idx, color)}
                      title="Stop color"
                    >
                      <span className={styles.gradStopSwatch} style={{ background: stop.color }} />
                    </ColorPickerPopover>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={stop.position}
                      className={styles.gradStopSlider}
                      onChange={(e) => updateStopPosition(idx, parseInt(e.target.value))}
                    />
                    <span className={styles.gradStopPct}>{Math.round(stop.position)}%</span>
                    <button
                      className={styles.gradStopRemove}
                      onClick={() => removeStop(idx)}
                      disabled={gradConfig.stops.length <= 2}
                      title="Remove stop"
                    >
                      ×
                    </button>
                  </div>
                ))}

                {/* ── Live preview ─────────────────────────────────────── */}
                <div className={styles.gradPreviewBar} style={{ background: currentCss }} />
              </div>
            )}

            {tab === 'image' && (
              <>
                {storing && <span className={styles.driveNote}>Saving image…</span>}
                {storeError && <span className={styles.driveNote}>{storeError}</span>}

                {/* ── Source switcher ──────────────────────────────────── */}
                <div className={styles.imgSourceRow}>
                  <button
                    className={`${styles.imgSourceBtn} ${imageSource === 'url' ? styles.imgSourceBtnActive : ''}`}
                    onClick={() => setImageSource('url')}
                  >
                    URL
                  </button>
                  <button
                    className={`${styles.imgSourceBtn} ${imageSource === 'local' ? styles.imgSourceBtnActive : ''}`}
                    onClick={() => setImageSource('local')}
                  >
                    Local
                  </button>
                  {onFetchDriveImages && (
                    <button
                      className={`${styles.imgSourceBtn} ${imageSource === 'drive' ? styles.imgSourceBtnActive : ''}`}
                      onClick={() => { setImageSource('drive'); openDriveSource(); }}
                    >
                      Drive
                    </button>
                  )}
                </div>

                {/* ── URL source ───────────────────────────────────────── */}
                {imageSource === 'url' && (
                  <div className={styles.bgImageRow}>
                    <input
                      type="text"
                      className={styles.bgUrlInput}
                      placeholder="Image URL…"
                      value={imageUrl}
                      onChange={(e) => setImageUrl(e.target.value)}
                      onBlur={() => {
                        const url = imageUrl.trim();
                        if (!url) { onChange({ type: 'color', value: '#ffffff' }); return; }
                        setSelectedDriveId(null);
                        void applyImage({ kind: 'url', url }, url);
                      }}
                    />
                  </div>
                )}

                {/* ── Local source ─────────────────────────────────────── */}
                {imageSource === 'local' && (
                  <>
                    <button
                      className={styles.bgUploadBtn}
                      style={{ width: '100%' }}
                      onClick={() => fileInputRef.current?.click()}
                      title="Upload image from device"
                    >
                      Choose file…
                    </button>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/*"
                      className={styles.bgFileInput}
                      onChange={handleFileUpload}
                    />
                  </>
                )}

                {/* ── Drive source ─────────────────────────────────────── */}
                {imageSource === 'drive' && (
                  <div className={styles.driveGrid}>
                    {driveLoading && <span className={styles.driveNote}>Loading…</span>}
                    {driveError && <span className={styles.driveNote}>{driveError}</span>}
                    {!driveLoading && !driveError && driveFiles.length === 0 && (
                      <span className={styles.driveNote}>No images found in Drive.</span>
                    )}
                    {driveFiles.map((f) => (
                      <button
                        key={f.id}
                        className={`${styles.driveThumb} ${
                          selectedDriveId === f.id || (background.type === 'image' && background.value === f.url)
                            ? styles.driveThumbActive
                            : ''
                        }`}
                        title={f.name}
                        onClick={() => {
                          setSelectedDriveId(f.id);
                          void applyImage({ kind: 'drive', item: f }, f.url);
                        }}
                      >
                        {f.thumbnailUrl ? (
                          <StoredImage src={f.thumbnailUrl} alt={f.name} className={styles.driveThumbImg} />
                        ) : (
                          <span className={styles.driveThumbFallback}>🖼</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}

                {/* ── Preview ──────────────────────────────────────────── */}
                {background.type === 'image' && background.value && (
                  <div
                    className={styles.bgImagePreview}
                    style={{ backgroundImage: `url(${background.value})`, backgroundSize: 'cover', backgroundPosition: 'center' }}
                  />
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
