/**
 * The Properties panel (issue #257): a note's front matter as fields, each edit
 * rewriting only the property it changes.
 */

import React, { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NoteProperties } from '@/app/(apps)/notes/editor/NoteProperties';
import type { FrontMatter } from '@/lib/noteFrontMatter';

const YAML = `title: Plans   # display name
tags: [work]
created: 2024-01-05
draft: false
nested:
  a: 1`;

/** The panel with its own state, as the editor holds it, and every change recorded. */
function Harness({ initial, onChange }: { initial: FrontMatter | null; onChange: (fm: FrontMatter | null) => void }) {
  const [fm, setFm] = useState(initial);
  return <NoteProperties frontMatter={fm} onChange={next => { setFm(next); onChange(next); }} />;
}

function renderPanel(yaml: string | null = YAML) {
  const onChange = vi.fn();
  render(<Harness initial={yaml === null ? null : { yaml, close: '---' }} onChange={onChange} />);
  const last = () => onChange.mock.calls.at(-1)?.[0] as FrontMatter | null;
  return { onChange, last };
}

describe('NoteProperties', () => {
  it('shows each property as a field of its kind', () => {
    renderPanel();
    expect(screen.getByLabelText('title')).toHaveValue('Plans');
    expect(screen.getByText('work')).toBeInTheDocument();
    expect(screen.getByLabelText('created')).toHaveValue('2024-01-05');
    expect(screen.getByLabelText('draft')).not.toBeChecked();
    expect(screen.getByText(/Nested value/)).toBeInTheDocument();
  });

  it('rewrites only the edited property, keeping its comment and every other line', () => {
    const { last } = renderPanel();
    fireEvent.change(screen.getByLabelText('title'), { target: { value: 'Big plans' } });
    expect(last()?.yaml).toBe(YAML.replace('title: Plans', 'title: Big plans'));
  });

  it('adds a tag as a chip and keeps a flow list a flow list', () => {
    const { last } = renderPanel();
    const input = screen.getByLabelText('tags');
    fireEvent.change(input, { target: { value: 'home' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(last()?.yaml.split('\n')[1]).toBe('tags: [ work, home ]');
    expect(screen.getByText('home')).toBeInTheDocument();
  });

  it('removes a property', () => {
    const { last } = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Remove draft' }));
    expect(last()?.yaml).toBe(YAML.replace('draft: false\n', ''));
  });

  it('adds a property, typed by what the key means', () => {
    const { last } = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /Add property/ }));
    fireEvent.change(screen.getByLabelText('New property name'), { target: { value: 'aliases' } });
    // A known key's type is fixed: aliases are a list.
    expect(screen.getByLabelText('New property type')).toHaveValue('list');
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(last()?.yaml).toBe(`${YAML}\naliases: []`);
  });

  it('starts front matter on a note that has none', () => {
    const { last } = renderPanel(null);
    fireEvent.click(screen.getByRole('button', { name: /Add properties/ }));
    expect(last()).toEqual({ yaml: '', close: '---' });
    fireEvent.change(screen.getByLabelText('New property name'), { target: { value: 'status' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(last()).toEqual({ yaml: 'status: ""', close: '---' });
  });

  it('keeps YAML it cannot read exactly as written, and offers it as text', () => {
    const { onChange } = renderPanel('title: [unclosed');
    expect(screen.getByRole('status')).toHaveTextContent(/kept exactly as written/);
    expect(screen.queryByRole('button', { name: /Add property/ })).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('edits the whole block as YAML', () => {
    const { last } = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /Edit as YAML/ }));
    fireEvent.change(screen.getByLabelText('Front matter YAML'), { target: { value: 'title: Rewritten\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(last()).toEqual({ yaml: 'title: Rewritten', close: '---' });
    expect(screen.getByLabelText('title')).toHaveValue('Rewritten');
  });
});
