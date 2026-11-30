/**
 * A toolbar short of room gives way a step at a time, measured, only as far as it must (issue #57):
 * its fields narrow, then its groups fold into one button each from the far end back, and past
 * that it wraps as it always did.
 *
 * jsdom lays nothing out, so the bar's widths are faked from what it draws: a group at full size is
 * 100px wide and a folded one 30px.
 */

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { preferences } from '@neutrino/preferences';
import { ToolbarItems, type ToolDef } from '@/components/editorChrome/ToolbarItems';

let room = 1000;
let resized: (() => void) | null = null;

const tools: ToolDef[] = [
  { id: 'history', render: () => <button type="button">Undo</button> },
  { id: 'marks', render: () => <button type="button">Bold</button>, collapse: { icon: <span>B</span> } },
  { id: 'align', render: () => <button type="button">Align left</button>, collapse: { icon: <span>L</span> } },
];

function drawnWidth(bar: HTMLElement) {
  return [...bar.querySelectorAll('[data-tool]')].reduce((sum, el) => sum + (el.hasAttribute('data-folded') ? 30 : 100), 0);
}

function bar() {
  return render(
    <div data-testid="bar" data-toolbar-root="">
      <ToolbarItems editor="docs" tools={tools} divider={<span />} />
    </div>,
  );
}

const folded = () => [...document.querySelectorAll('[data-folded]')].map(el => el.getAttribute('data-tool'));

beforeEach(() => {
  preferences.reset('editor.toolbars');
  room = 1000;
  resized = null;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-toolbar-root') ? room : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-toolbar-root') ? drawnWidth(this) : 0;
  });
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resized = callback; }
    observe() {}
    disconnect() {}
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('toolbar scaling', () => {
  it('draws everything at full size when there is room', () => {
    bar();
    expect(folded()).toEqual([]);
    expect(document.querySelector('[data-toolbar-fit]')).toBeNull();
  });

  it('narrows its fields first, then folds from the far end only as far as it must', () => {
    room = 250;
    bar();
    // 300px drawn: narrowing the fields (fit 1) is not enough, folding Align (230px) is.
    expect(folded()).toEqual(['align']);
    expect(document.querySelector('[data-toolbar-fit]')?.getAttribute('data-toolbar-fit')).toBe('2');
    expect(screen.getByRole('button', { name: 'Bold' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Align' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('never folds a group that has no folded form, and stops once everything that can has', () => {
    room = 50;
    bar();
    expect(folded()).toEqual(['marks', 'align']);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
  });

  it('steps on as the toolbar narrows and starts again from full size as it grows', () => {
    bar();
    expect(folded()).toEqual([]);
    room = 180;
    act(() => resized?.());
    expect(folded()).toEqual(['marks', 'align']);
    room = 1000;
    act(() => resized?.());
    expect(folded()).toEqual([]);
  });

  it('opens a folded group in a panel that stays open while it is used', () => {
    room = 250;
    bar();
    fireEvent.click(screen.getByRole('button', { name: 'Align' }));
    const panel = screen.getByRole('group', { name: 'Align' });
    const tool = screen.getByRole('button', { name: 'Align left' });
    expect(panel).toContainElement(tool);
    fireEvent.mouseDown(tool);
    fireEvent.click(tool);
    expect(screen.getByRole('group', { name: 'Align' })).toBeInTheDocument();
  });

  it('keeps the panel open for a popover the group opened, and closes it on a click elsewhere', () => {
    room = 250;
    bar();
    fireEvent.click(screen.getByRole('button', { name: 'Align' }));
    // A colour picker or the font sizes, opened from the panel, lands on <body> after it.
    const popover = document.createElement('div');
    document.body.appendChild(popover);
    fireEvent.mouseDown(popover);
    expect(screen.getByRole('group', { name: 'Align' })).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByTestId('bar'));
    expect(screen.queryByRole('group', { name: 'Align' })).toBeNull();
    popover.remove();
  });
});
