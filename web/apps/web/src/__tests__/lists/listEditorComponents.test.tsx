/**
 * The Lists editor's interactive pieces, each driven through a small harness that
 * holds the document the way `ListEditor` does (state + the model's operations), so
 * the assertions are on the resulting list, not on calls.
 *
 *   - Rows: typing names an item, Enter adds the next, Backspace on an empty one
 *     removes it, checking records completion, placement settings hide/sink rows,
 *     and numbered/bulleted lists show no checkbox.
 *   - Board: a column per setting, cards where their column says, Add card.
 *   - Person field: picking a user stores the id; typing stores a name.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import React, { useState } from 'react';
import userEvent from '@testing-library/user-event';

vi.mock('../../app/(apps)/lists/editor/ListEditor.module.css', () => ({
  default: new Proxy({}, { get: (_t, key) => String(key) }),
}));

import {
  createItem,
  createList,
  insertItem,
  removeItem,
  setCompleted,
  updateItem,
  updateSettings,
  type ListDocument,
  type ListPerson,
} from '@neutrino/api-lists';
import { ListItems } from '../../app/(apps)/lists/editor/ListItems';
import { ListBoard } from '../../app/(apps)/lists/editor/ListBoard';
import { PersonField } from '../../app/(apps)/lists/editor/PersonField';
import { ListProperties } from '../../app/(apps)/lists/editor/ListProperties';
import { ItemDetail } from '../../app/(apps)/lists/editor/ItemDetail';

const PEOPLE = [
  { userId: 'u-alice', name: 'Alice', email: 'alice@example.com' },
  { userId: 'u-bob', name: 'Bob', email: 'bob@example.com' },
];
const ME: ListPerson = { userId: 'u-alice', name: 'Alice' };

function seed(names: string[], patch: Partial<ListDocument['settings']> = {}): ListDocument {
  return names.reduce((d, name) => insertItem(d, createItem({ name })), updateSettings(createList(), patch));
}

function RowsHarness({ initial, onDoc, onOpen, readOnly }: { initial: ListDocument; onDoc: (d: ListDocument) => void; onOpen?: (id: string) => void; readOnly?: boolean }) {
  const [doc, setDoc] = useState(initial);
  const [focusId, setFocusId] = useState<string | null>(null);
  const apply = (f: (d: ListDocument) => ListDocument) => setDoc((d) => { const n = f(d); onDoc(n); return n; });
  return (
    <ListItems
      doc={doc}
      people={PEOPLE}
      selectedId={null}
      focusId={focusId}
      onFocused={() => setFocusId(null)}
      onRename={(id, name) => apply((d) => updateItem(d, id, { name }))}
      onToggle={(id, c) => apply((d) => setCompleted(d, id, c, ME))}
      onAddAfter={(after) => { const item = createItem(); apply((d) => insertItem(d, item, after)); setFocusId(item.id); }}
      onRemove={(id) => apply((d) => removeItem(d, id))}
      onMove={vi.fn()}
      onOpen={onOpen ?? vi.fn()}
      readOnly={readOnly}
    />
  );
}

function renderRows(initial: ListDocument, onOpen: (id: string) => void = vi.fn()) {
  let latest = initial;
  render(<RowsHarness initial={initial} onDoc={(d) => { latest = d; }} onOpen={onOpen} />);
  return () => latest;
}

describe('ListItems', () => {
  it('names an item as you type, and Enter adds and focuses the next one', () => {
    const current = renderRows(seed(['Milk']));
    const [input] = screen.getAllByRole('textbox', { name: 'Item name' });
    fireEvent.change(input, { target: { value: 'Oat milk' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(current().items.map((i) => i.name)).toEqual(['Oat milk', '']);
    const inputs = screen.getAllByRole('textbox', { name: 'Item name' });
    expect(document.activeElement).toBe(inputs[1]);
  });

  it('Cmd/Ctrl+Enter opens the item’s details instead of adding one', () => {
    const onOpen = vi.fn();
    const doc = seed(['Milk']);
    const current = renderRows(doc, onOpen);
    const input = screen.getByRole('textbox', { name: 'Item name' });
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(onOpen).toHaveBeenCalledWith(doc.items[0].id);
    expect(current().items).toHaveLength(1);
  });

  it('read-only rows can be read and opened, but not changed', () => {
    const onOpen = vi.fn();
    let latest: ListDocument | null = null;
    const doc = seed(['Milk', '']);
    render(<RowsHarness initial={doc} onDoc={(d) => { latest = d; }} onOpen={onOpen} readOnly />);
    const inputs = screen.getAllByRole('textbox', { name: 'Item name' });
    expect(inputs[0]).toHaveAttribute('readonly');
    expect(screen.getByRole('checkbox', { name: 'Mark “Milk” done' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Add item/ })).toBeNull();
    fireEvent.keyDown(inputs[0], { key: 'Enter' });
    fireEvent.keyDown(inputs[1], { key: 'Backspace' });
    expect(latest).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Details for Milk' }));
    expect(onOpen).toHaveBeenCalledWith(doc.items[0].id);
  });

  it('Backspace on an empty item removes it', () => {
    const current = renderRows(seed(['Milk', '']));
    const inputs = screen.getAllByRole('textbox', { name: 'Item name' });
    fireEvent.keyDown(inputs[1], { key: 'Backspace' });
    expect(current().items.map((i) => i.name)).toEqual(['Milk']);
  });

  it('Backspace inside a name edits the text, not the list', () => {
    const current = renderRows(seed(['Milk']));
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Item name' }), { key: 'Backspace' });
    expect(current().items).toHaveLength(1);
  });

  it('checking an item off records who and when', () => {
    const current = renderRows(seed(['Milk']));
    fireEvent.click(screen.getByRole('checkbox'));
    expect(current().items[0]).toMatchObject({ completedBy: ME });
    expect(current().items[0].completedAt).toBeTruthy();
  });

  it('hides completed items when the setting says so, and says how many', () => {
    let doc = seed(['a', 'b'], { completed: 'hidden' });
    doc = setCompleted(doc, doc.items[0].id, true, ME);
    renderRows(doc);
    expect(screen.getAllByRole('textbox', { name: 'Item name' })).toHaveLength(1);
    expect(screen.getByText('1 completed item hidden')).toBeTruthy();
  });

  it('shows numbers on a numbered list and bullets on a bulleted one, with no checkboxes', () => {
    const { unmount } = render(<RowsHarness initial={seed(['a', 'b'], { type: 'numbered' })} onDoc={() => {}} />);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText('2.')).toBeTruthy();
    unmount();
    render(<RowsHarness initial={seed(['a'], { type: 'bulleted' })} onDoc={() => {}} />);
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('shows the owner and due date on the row, marking an overdue one', () => {
    let doc = seed(['Milk']);
    doc = updateItem(doc, doc.items[0].id, { owner: { userId: 'u-bob' }, due: '2000-01-01' });
    renderRows(doc);
    expect(screen.getByTitle('Owner: Bob')).toBeTruthy();
    expect(screen.getByTitle('Overdue')).toBeTruthy();
  });
});

describe('ListBoard', () => {
  it('draws a column per setting with each card in its column', () => {
    let doc = seed(['a', 'b', 'c'], { type: 'board' });
    doc = updateItem(doc, doc.items[1].id, { column: 'doing' });
    render(
      <ListBoard doc={doc} people={PEOPLE} selectedId={null} onOpen={vi.fn()} onAddToColumn={vi.fn()} onDropCard={vi.fn()} />,
    );
    const names = (column: string) =>
      within(screen.getByRole('region', { name: column })).queryAllByRole('listitem').map((el) => el.getAttribute('aria-label'));
    expect(names('To do')).toEqual(['a', 'c']);
    expect(names('Doing')).toEqual(['b']);
    expect(names('Done')).toEqual([]);
  });

  it('adds a card to the column whose button was pressed', () => {
    const onAdd = vi.fn();
    render(
      <ListBoard doc={seed([], { type: 'board' })} people={PEOPLE} selectedId={null} onOpen={vi.fn()} onAddToColumn={onAdd} onDropCard={vi.fn()} />,
    );
    fireEvent.click(within(screen.getByRole('region', { name: 'Doing' })).getByRole('button', { name: /Add card/ }));
    expect(onAdd).toHaveBeenCalledWith('doing');
  });

  it('opens a card on Enter', () => {
    const onOpen = vi.fn();
    const doc = seed(['a'], { type: 'board' });
    render(<ListBoard doc={doc} people={PEOPLE} selectedId={null} onOpen={onOpen} onAddToColumn={vi.fn()} onDropCard={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('listitem', { name: 'a' }), { key: 'Enter' });
    expect(onOpen).toHaveBeenCalledWith(doc.items[0].id);
  });
});

describe('PersonField', () => {
  function renderField(value?: ListPerson) {
    const onChange = vi.fn();
    render(<PersonField label="Owner" value={value} people={PEOPLE} onChange={onChange} />);
    return { onChange, input: screen.getByRole('combobox') as HTMLInputElement };
  }

  it('picking a suggestion stores the user', () => {
    const { onChange, input } = renderField();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'bo' } });
    fireEvent.mouseDown(screen.getByRole('option', { name: /Bob/ }));
    expect(onChange).toHaveBeenCalledWith({ userId: 'u-bob', name: 'Bob' });
  });

  it('typing someone who is not a user stores the name', () => {
    const { onChange, input } = renderField();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'Grandma' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith({ name: 'Grandma' });
  });

  it('typing a user’s exact name is that user', () => {
    const { onChange, input } = renderField();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'alice' } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledWith({ userId: 'u-alice', name: 'Alice' });
  });

  it('shows a stored user by their current name, and clears', () => {
    const { onChange, input } = renderField({ userId: 'u-bob' });
    expect(input.value).toBe('Bob');
    fireEvent.click(screen.getByRole('button', { name: 'Clear owner' }));
    expect(onChange).toHaveBeenCalledWith(undefined);
  });
});

describe('ListProperties', () => {
  function PropsHarness({ onValue }: { onValue: (v: unknown) => void }) {
    const [fm, setFm] = useState<Record<string, string | number | boolean | string[]>>({ price: '' });
    return <ListProperties frontMatter={fm} onChange={(next) => { setFm(next); onValue(next.price); }} />;
  }

  it('keeps what is typed, and reads it as a number or yes/no only on leaving the field', async () => {
    const user = userEvent.setup();
    const onValue = vi.fn();
    render(<PropsHarness onValue={onValue} />);
    const input = screen.getByLabelText('price') as HTMLInputElement;
    const enter = async (text: string) => {
      await user.clear(input);
      await user.type(input, text);
      expect(input.value).toBe(text);
      await user.tab();
    };

    // One key at a time: "1.0" used to become 1, so "1.05" came out as "15".
    await enter('1.05');
    expect(onValue).toHaveBeenLastCalledWith(1.05);
    await enter('123 Main');
    expect(onValue).toHaveBeenLastCalledWith('123 Main');
    await enter('true story');
    expect(onValue).toHaveBeenLastCalledWith('true story');
  });
});

describe('ItemDetail', () => {
  it('keeps the day the person sees when the time is turned off', () => {
    const tz = process.env.TZ;
    process.env.TZ = 'Australia/Sydney';
    try {
      // 9am on 5 March in Sydney, which is still 4 March in UTC.
      const item = createItem({ name: 'Call', due: '2026-03-04T22:00:00.000Z' });
      const onChange = vi.fn();
      render(
        <ItemDetail
          doc={insertItem(createList(), item)}
          item={item}
          people={PEOPLE}
          onChange={onChange}
          onToggleComplete={vi.fn()}
          onMoveToColumn={vi.fn()}
          onDelete={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByLabelText('Time'));
      expect(onChange).toHaveBeenCalledWith({ due: '2026-03-05' });
    } finally {
      process.env.TZ = tz;
    }
  });
});
