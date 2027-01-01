import { describe, expect, it } from 'vitest';
import { makeDefaultPresentation, masterForNewText } from '@/app/(apps)/slides/editor/slideEditorConstants';

describe('the master that new text is written in', () => {
  const deck = makeDefaultPresentation();
  const dark = { ...deck.theme, backgroundColor: '#111827', textColor: '#f9fafb' };

  it('is the deck\'s own in the usual theme', () => {
    expect(masterForNewText(deck)).toEqual(deck.master);
    expect(masterForNewText({ theme: deck.theme })).toEqual(deck.master);
  });

  it('takes the theme\'s text colour where nobody chose one', () => {
    expect(masterForNewText({ theme: dark })).toMatchObject({ titleColor: '#f9fafb', bodyColor: '#f9fafb', titleFontSize: 40 });
    expect(masterForNewText({ theme: dark, master: { ...deck.master!, titleColor: '#ff0000' } })).toMatchObject({ titleColor: '#ff0000', bodyColor: '#f9fafb' });
  });
});
