'use client';

import React from 'react';
import { ColorPickerPopover } from '@neutrino/ui';
import type { DiagramPage, EditorSelection, DiagramShape, DiagramConnector } from '../types';
import { useAvailableFonts } from '@/hooks/useAvailableFonts';
import { DiagramFillPicker } from './DiagramFillPicker';
import styles from './PropertiesPanel.module.css';

interface PropertiesPanelProps {
  selection: EditorSelection;
  page: DiagramPage;
  onShapeUpdate: (id: string, changes: Partial<DiagramShape>) => void;
  onConnectorUpdate: (id: string, changes: Partial<DiagramConnector>) => void;
}

export function PropertiesPanel({
  selection,
  page,
  onShapeUpdate,
  onConnectorUpdate,
}: PropertiesPanelProps) {
  const selectedShapes = page.shapes.filter((s) => selection.shapeIds.has(s.id));
  const selectedConnectors = page.connectors.filter((c) => selection.connectorIds.has(c.id));
  const singleShape = selectedShapes.length === 1 ? selectedShapes[0] : null;
  const singleConnector = selectedConnectors.length === 1 ? selectedConnectors[0] : null;

  return (
    <div className={styles.panel}>
      <div className={styles.scroll}>
        {!singleShape && !singleConnector && (
          <div className={styles.empty}>
            Select a shape or connector to edit its properties.
          </div>
        )}

        {singleShape && (
          <ShapeProperties
            shape={singleShape}
            onUpdate={(changes) => onShapeUpdate(singleShape.id, changes)}
          />
        )}

        {singleConnector && (
          <ConnectorProperties
            connector={singleConnector}
            onUpdate={(changes) => onConnectorUpdate(singleConnector.id, changes)}
          />
        )}

        {selectedShapes.length > 1 && (
          <MultiShapeProperties
            shapes={selectedShapes}
            onUpdate={(changes) => {
              selectedShapes.forEach((s) => onShapeUpdate(s.id, changes));
            }}
          />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Single shape properties
// ---------------------------------------------------------------------------

function ShapeProperties({
  shape,
  onUpdate,
}: {
  shape: DiagramShape;
  onUpdate: (changes: Partial<DiagramShape>) => void;
}) {
  const { fontFamilyNames } = useAvailableFonts();
  const { style, x, y, width, height, rotation } = shape;

  return (
    <div className={styles.section}>
      <div className={styles.sectionTitle}>Geometry</div>
      <div className={styles.geoRow}>
        <label htmlFor="properties-panel-x">X</label>
        <input id="properties-panel-x"
          type="number"
          value={Math.round(x)}
          onChange={(e) => onUpdate({ x: Number(e.target.value) })}
          className={styles.numInput}
        />
        <label htmlFor="properties-panel-y">Y</label>
        <input id="properties-panel-y"
          type="number"
          value={Math.round(y)}
          onChange={(e) => onUpdate({ y: Number(e.target.value) })}
          className={styles.numInput}
        />
      </div>
      <div className={styles.geoRow}>
        <label htmlFor="properties-panel-w">W</label>
        <input id="properties-panel-w"
          type="number"
          value={Math.round(width)}
          onChange={(e) => onUpdate({ width: Math.max(10, Number(e.target.value)) })}
          className={styles.numInput}
        />
        <label htmlFor="properties-panel-h">H</label>
        <input id="properties-panel-h"
          type="number"
          value={Math.round(height)}
          onChange={(e) => onUpdate({ height: Math.max(10, Number(e.target.value)) })}
          className={styles.numInput}
        />
      </div>
      <div className={styles.row}>
        <label htmlFor="properties-panel-rotation">Rotation</label>
        <input id="properties-panel-rotation"
          type="number"
          value={rotation ?? 0}
          onChange={(e) => onUpdate({ rotation: Number(e.target.value) })}
          className={styles.numInputSingle}
        />
        <label>°</label>
      </div>

      <div className={styles.sectionTitle}>Style</div>
      <div className={styles.row}>
        <label>Fill</label>
        <DiagramFillPicker
          style={style}
          onChange={(change) => onUpdate({ style: { ...style, ...change } })}
        />
      </div>
      <div className={styles.row}>
        <label>Stroke</label>
        <ColorPickerPopover showAlpha
          color={style.stroke}
          onChange={(hex) => onUpdate({ style: { ...style, stroke: hex } })}
          title="Stroke color"
        />
      </div>
      <div className={styles.row}>
        <label htmlFor="properties-panel-stroke-width">Stroke Width</label>
        <input id="properties-panel-stroke-width"
          type="number"
          min={0.5}
          max={20}
          step={0.5}
          value={style.strokeWidth}
          onChange={(e) =>
            onUpdate({ style: { ...style, strokeWidth: Number(e.target.value) } })
          }
          className={styles.numInputSingle}
        />
      </div>
      <div className={styles.row}>
        <label>Text color</label>
        <ColorPickerPopover showAlpha
          color={style.textColor}
          onChange={(hex) => onUpdate({ style: { ...style, textColor: hex } })}
          title="Text color"
        />
      </div>
      <div className={styles.row}>
        <label htmlFor="properties-panel-font-size">Font size</label>
        <input id="properties-panel-font-size"
          type="number"
          min={8}
          max={72}
          value={style.fontSize}
          onChange={(e) =>
            onUpdate({ style: { ...style, fontSize: Number(e.target.value) } })
          }
          className={styles.numInputSingle}
        />
      </div>
      <div className={styles.row}>
        <label htmlFor="properties-panel-font-family">Font family</label>
        <select id="properties-panel-font-family"
          value={style.fontFamily}
          onChange={(e) => onUpdate({ style: { ...style, fontFamily: e.target.value } })}
          className={styles.select}
        >
          {fontFamilyNames.map((f) => (
            <option key={f.value} value={f.value}>{f.label}</option>
          ))}
        </select>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Single connector properties
// ---------------------------------------------------------------------------

function ConnectorProperties({
  connector,
  onUpdate,
}: {
  connector: DiagramConnector;
  onUpdate: (changes: Partial<DiagramConnector>) => void;
}) {
  const { style, type, label } = connector;

  return (
    <div className={styles.section}>
      <div className={styles.sectionTitle}>Connector</div>
      <div className={styles.row}>
        <label htmlFor="properties-panel-type">Type</label>
        <select id="properties-panel-type"
          value={type}
          onChange={(e) => onUpdate({ type: e.target.value as DiagramConnector['type'] })}
          className={styles.select}
        >
          <option value="straight">Straight</option>
          <option value="orthogonal">Orthogonal</option>
          <option value="curved">Curved</option>
          <option value="elbow">Elbow</option>
        </select>
      </div>
      <div className={styles.row}>
        <label htmlFor="properties-panel-label">Label</label>
        <input id="properties-panel-label"
          type="text"
          value={label}
          onChange={(e) => onUpdate({ label: e.target.value })}
          className={styles.textInput}
        />
      </div>
      <div className={styles.sectionTitle}>Style</div>
      <div className={styles.row}>
        <label>Color</label>
        <ColorPickerPopover showAlpha
          color={style.stroke}
          onChange={(hex) => onUpdate({ style: { ...style, stroke: hex } })}
          title="Connector color"
        />
        <label htmlFor="properties-panel-width">Width</label>
        <input id="properties-panel-width"
          type="number"
          min={0.5}
          max={10}
          step={0.5}
          value={style.strokeWidth}
          onChange={(e) =>
            onUpdate({ style: { ...style, strokeWidth: Number(e.target.value) } })
          }
          className={styles.numInput}
        />
      </div>
      <div className={styles.row}>
        <label htmlFor="properties-panel-start-arrow">Start arrow</label>
        <select id="properties-panel-start-arrow"
          value={style.startArrow}
          onChange={(e) =>
            onUpdate({ style: { ...style, startArrow: e.target.value as DiagramConnector['style']['startArrow'] } })
          }
          className={styles.select}
        >
          <option value="none">None</option>
          <option value="filled">Filled</option>
          <option value="open">Open</option>
          <option value="diamond">Diamond</option>
          <option value="circle">Circle</option>
        </select>
      </div>
      <div className={styles.row}>
        <label htmlFor="properties-panel-end-arrow">End arrow</label>
        <select id="properties-panel-end-arrow"
          value={style.endArrow}
          onChange={(e) =>
            onUpdate({ style: { ...style, endArrow: e.target.value as DiagramConnector['style']['endArrow'] } })
          }
          className={styles.select}
        >
          <option value="none">None</option>
          <option value="filled">Filled</option>
          <option value="open">Open</option>
          <option value="diamond">Diamond</option>
          <option value="circle">Circle</option>
        </select>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Multi-shape bulk properties
// ---------------------------------------------------------------------------

function MultiShapeProperties({
  shapes,
  onUpdate,
}: {
  shapes: DiagramShape[];
  onUpdate: (changes: Partial<DiagramShape>) => void;
}) {
  const { fontFamilyNames } = useAvailableFonts();
  const firstStyle = shapes[0].style;

  return (
    <div className={styles.section}>
      <div className={styles.sectionTitle}>
        {shapes.length} shapes selected
      </div>
      <div className={styles.row}>
        <label>Fill</label>
        <DiagramFillPicker
          style={firstStyle}
          onChange={(change) => onUpdate({ style: { ...firstStyle, ...change } })}
        />
      </div>
      <div className={styles.row}>
        <label>Stroke</label>
        <ColorPickerPopover showAlpha
          color={firstStyle.stroke}
          onChange={(hex) => onUpdate({ style: { ...firstStyle, stroke: hex } })}
          title="Stroke color"
        />
      </div>
      <div className={styles.row}>
        <label htmlFor="properties-panel-font-family-2">Font family</label>
        <select id="properties-panel-font-family-2"
          value={firstStyle.fontFamily}
          onChange={(e) => onUpdate({ style: { ...firstStyle, fontFamily: e.target.value } })}
          className={styles.select}
        >
          {fontFamilyNames.map((f) => (
            <option key={f.value} value={f.value}>{f.label}</option>
          ))}
        </select>
      </div>
    </div>
  );
}
