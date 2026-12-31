/** A text box or the notes, while somebody else types in the same text. */

import { describe, it, expect } from 'vitest';
import React, { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import SharedTextArea from '@/app/(apps)/slides/editor/SharedTextArea';

let shared = '';
let others: (text: string) => void;

function Host({ initial, startWith }: { initial: string; startWith?: string }) {
  const [value, setValue] = useState(initial);
  shared = value;
  others = (text) => act(() => setValue(text));
  return <SharedTextArea aria-label="text" value={value} startWith={startWith} onEdit={(change) => setValue(change)} />;
}
const area = () => screen.getByLabelText('text') as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(area(), { target: { value: text } });

describe('SharedTextArea', () => {
  it('shares each keystroke, and shows what others type without moving the cursor off its word', () => {
    render(<Host initial="hello world" />);
    type('hello big world');
    expect(shared).toBe('hello big world');
    area().focus();
    area().setSelectionRange(9, 9);
    others('Oh, hello big world');
    expect(area().value).toBe('Oh, hello big world');
    expect(area().selectionStart).toBe(13);
    others('Oh, hello big world!');
    expect(area().selectionStart).toBe(13);
    type('Oh, hello bigger world!');
    expect(shared).toBe('Oh, hello bigger world!');
  });

  it('starts from the text as it is by then, when others changed it before anything was typed', () => {
    render(<Host initial="" />);
    others('round 0');
    expect(area().value).toBe('round 0');
    type('');
    type('r');
    expect(shared).toBe('r');
  });

  it('does not touch what is being composed, and takes in the rest when that is done', () => {
    render(<Host initial="abc" />);
    fireEvent.compositionStart(area());
    type('abcd');
    others('Xabcd');
    expect(area().value).toBe('abcd');
    type('abcde');
    expect(shared).toBe('Xabcde');
    fireEvent.compositionEnd(area());
    expect(area().value).toBe('Xabcde');
    type('Xabcdef');
    expect(shared).toBe('Xabcdef');
  });

  it('replaces the text when typing started on the selected box', () => {
    render(<Host initial="Click to add title" startWith="H" />);
    expect(area().value).toBe('H');
    expect(shared).toBe('H');
    type('Hi');
    expect(shared).toBe('Hi');
  });

  it('is not confused by Windows line ends', () => {
    render(<Host initial={'one\r\ntwo'} />);
    type('one\ntwo!');
    expect(shared).toBe('one\ntwo!');
  });
});
