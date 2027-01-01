'use client';

import React, { useLayoutEffect, useRef, useState } from 'react';
import { mergeText, textChange } from '@/lib/liveEntries';

/** As a text area has it: Windows line ends in a stored text would otherwise look like an edit. */
const plain = (text: string) => text.replace(/\r\n?/g, '\n');

interface Props extends Omit<React.ComponentProps<'textarea'>, 'value' | 'defaultValue' | 'onChange' | 'ref'> {
  value: string;
  /** Start with this in place of `value`, as if it had just been typed. */
  startWith?: string | null;
  /** Something was typed. `change` makes the same change to the text as it is by now. */
  onEdit: (change: (now: string) => string) => void;
}

/**
 * A text area for a text that others may be typing in too. What each one types goes into the shared
 * text as they type it, and what the others type appears here without moving the cursor off its words.
 */
export default function SharedTextArea({ value, startWith = null, onEdit, ...rest }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  /** The text both sides had last: what is typed next is a change to this. */
  const agreed = useRef(plain(value));
  const isComposing = useRef(false);
  // Never another: React would put it in the field itself, for as long as nothing has been typed.
  const [initial] = useState(startWith ?? value);

  const commit = (text: string) => {
    const base = agreed.current;
    if (text === base) return;
    agreed.current = text;
    onEdit((now) => mergeText(base, text, plain(now)));
  };

  const takeIn = () => {
    const el = ref.current;
    const next = plain(value);
    if (!el || isComposing.current) return;
    agreed.current = next;
    if (el.value === next) return;
    const { at, cut, added } = textChange(el.value, next);
    const place = (pos: number) => (pos <= at ? pos : pos >= at + cut ? pos + added.length - cut : at + added.length);
    const [start, end] = [place(el.selectionStart), place(el.selectionEnd)];
    el.value = next;
    // Setting a selection can take the focus, in Safari.
    if (document.activeElement === el) el.setSelectionRange(start, end);
  };

  const isFirst = useRef(true);
  useLayoutEffect(() => {
    if (isFirst.current) {
      isFirst.current = false;
      if (startWith !== null) commit(startWith);
      return;
    }
    takeIn();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  return (
    <textarea
      {...rest}
      ref={ref}
      defaultValue={initial}
      onChange={(e) => commit(e.target.value)}
      onCompositionStart={() => { isComposing.current = true; }}
      onCompositionEnd={(e) => {
        isComposing.current = false;
        commit(e.currentTarget.value);
        takeIn();
      }}
    />
  );
}
