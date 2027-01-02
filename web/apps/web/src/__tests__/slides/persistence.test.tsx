/**
 * A presentation as a stored, live file: `useLiveDeck` over a pretend server and a pretend relay. The
 * packages are real `.pptx` files.
 *
 *   - opening: what is read, and that nothing is shown or written that could not be (issues #43, #265);
 *   - saving: encrypted, complete, and still a template if it was one (issues #12, #95, #127, #235);
 *   - two windows: each other's edits, a file rewritten outside live editing (issues #395, #413).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { renderHook, act, waitFor, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@/lib/api', async () => (await import('../support/liveServer')).api({
  extractSlideText: (content: string) => content,
  filesystemApi: { updateFile: vi.fn(() => Promise.resolve()) },
}));
vi.mock('@neutrino/e2e-crypto', async () => ({ decryptFile: (await import('../support/liveServer')).unseal }));
vi.mock('@/hooks/useEncryptedDocumentContent', async () => (await import('../support/liveServer')).fileKeys);
vi.mock('@/lib/relayClient', async () => (await import('../support/liveServer')).relayClient);
vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'user-1', name: 'Me' }) }));
const indexOnSave = vi.hoisted(() => vi.fn());
vi.mock('@/lib/searchIndexUpdate', () => ({ indexOnSave }));
const preview = vi.hoisted(() => ({ saved: vi.fn(), loaded: vi.fn() }));
vi.mock('@/hooks/useDocumentPreview', () => ({ useDocumentPreview: () => preview }));
const toast = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('@neutrino/ui', () => ({ useToast: () => toast }));

import { DEK, lastWrite, relay, seal, server, session, settle, startOver, unseal, writeElsewhere } from '../support/liveServer';
import { useLiveDeck } from '@/app/(apps)/slides/editor/hooks/useLiveDeck';
import { packDeck, readDeckFile } from '@/app/(apps)/slides/editor/live/deckFile';
import { pptxBytes } from '@/app/(apps)/slides/editor/pptxExport';
import { SLIDE_STARTER_TEMPLATES } from '@/app/(apps)/slides/editor/slideStarterTemplates';
import type { SlidePresentation, TextElement } from '@/app/(apps)/slides/editor/slideEditorTypes';
import { filesystemApi } from '@/lib/api';
import { looksLikeOoxml, packNeutrinoModel, readLiveState, readNeutrinoModel } from '@/lib/ooxmlContainer';
import { readPptx } from '@/lib/ooxml/pptx/read';
import { readPackageKind, setPackageKind } from '@/lib/ooxml/packageKind';

const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const POTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.template';

const DECK = SLIDE_STARTER_TEMPLATES[0].build();

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);
const mount = () => renderHook(() => useLiveDeck(server.id, async () => null), { wrapper });
type Editor = ReturnType<typeof mount>;
const opened = (e: Editor) => waitFor(() => expect(e.result.current.status.state).toBe('ready'));
async function open(): Promise<Editor> {
  const editor = mount();
  await opened(editor);
  await settle();
  return editor;
}

const deck = (e: Editor) => e.result.current.presentation;
const notes = (e: Editor) => deck(e).slides.map((s) => s.notes);
const say = (text: string, slide = 0) => (d: SlidePresentation) =>
  ({ ...d, slides: d.slides.map((s, i) => (i === slide ? { ...s, notes: text } : s)) });
const edit = (e: Editor, change: (d: SlidePresentation) => SlidePresentation) => act(() => e.result.current.apply(change));
const save = (e: Editor) => act(() => e.result.current.save());
const stored = () => readPptx(lastWrite().bytes);

beforeEach(async () => {
  vi.clearAllMocks();
  startOver({ bytes: seal(await packDeck(DECK)), name: 'Pitch.pptx', mime: PPTX_MIME });
});

afterEach(async () => {
  cleanup();
  await new Promise((r) => { setTimeout(r); });
  localStorage.clear();
});

describe('opening a presentation', () => {
  it('brings back everything Neutrino wrote, and writes nothing', async () => {
    const e = await open();
    expect(deck(e)).toEqual(DECK);
    expect(e.result.current.title).toBe('Pitch');
    expect(e.result.current.saveState).toBe('saved');
    expect(preview.loaded).toHaveBeenCalledTimes(1);
    await save(e);
    expect(server.writes).toEqual([]);
  });

  it('imports a deck from somewhere else, the same in every window, and stores it encrypted', async () => {
    server.bytes = await pptxBytes(DECK);
    const [a, b] = await Promise.all([readDeckFile(server.id, DEK), readDeckFile(server.id, DEK)]);
    expect(a.state).toEqual(b.state);
    const e = await open();
    expect(deck(e).slides).toHaveLength(DECK.slides.length);
    await waitFor(() => expect(server.writes).toHaveLength(1));
    expect(lastWrite().dek).toBe(DEK);
  });

  it('writes a new, empty presentation as a real, encrypted package, once', async () => {
    server.bytes = new Uint8Array(0);
    const e = await open();
    await waitFor(() => expect(server.writes).toHaveLength(1));
    expect(looksLikeOoxml(lastWrite().bytes)).toBe(true);
    expect((await stored()).slides).toEqual(deck(e).slides);
    e.rerender();
    await save(e);
    expect(server.writes).toHaveLength(1);
  });

  it('takes no edits while it loads, and writes nothing if left meanwhile (issue #265)', async () => {
    let answer = () => {};
    server.hold = new Promise((r) => { answer = r; });
    const e = mount();
    await waitFor(() => expect(server.reads).toBe(1));
    edit(e, say('typed too soon'));
    expect(notes(e)).not.toContain('typed too soon');
    e.unmount();
    answer();
    await settle(20);
    expect(server.writes).toEqual([]);
  });

  it('waits for the key, and opens when it comes', async () => {
    session.dek = null;
    const e = mount();
    await waitFor(() => expect(e.result.current.status).toMatchObject({ state: 'error', message: expect.stringContaining('Unlock') }));
    await save(e);
    expect(server.writes).toEqual([]);
    session.resolved = false;
    e.rerender();
    Object.assign(session, { dek: DEK, resolved: true });
    e.rerender();
    await opened(e);
    expect(deck(e)).toEqual(DECK);
  });

  it.each([
    ['is not there', () => { server.missing = true; }],
    ['is something else', () => { Object.assign(server, { name: 'photo.png', mime: 'image/png' }); }],
    ['is damaged', () => { server.bytes = seal(new Uint8Array([0x50, 0x4b, 3, 4, 9, 9])); }],
    ['was encrypted with another key', () => { server.bytes = new Uint8Array([1, 2, 3, 4, 5]); }],
  ])('says so when the file %s, and writes nothing', async (_, breakIt) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    breakIt();
    const e = mount();
    await waitFor(() => expect(e.result.current.status.state).toBe('error'));
    edit(e, say('no'));
    await save(e);
    e.unmount();
    await settle(20);
    expect(server.writes).toEqual([]);
  });

  it('shows a viewer the deck, and changes nothing', async () => {
    server.role = 'viewer';
    const e = await open();
    edit(e, say('mine'));
    edit(e, say('mine'));
    expect(notes(e)).toEqual(DECK.slides.map((s) => s.notes));
    expect(toast.info).toHaveBeenCalledTimes(1);
    e.unmount();
    await settle(20);
    expect(server.writes).toEqual([]);
  });
});

describe('saving a presentation', () => {
  it('writes PowerPoint slides and the live state, all encrypted', async () => {
    const e = await open();
    edit(e, say('Breathe'));
    expect(e.result.current.saveState).toBe('unsaved');
    await save(e);
    expect(e.result.current.saveState).toBe('saved');
    expect(lastWrite()).toMatchObject({ name: 'Pitch.pptx', dek: DEK, kind: 'autosave' });
    expect((await stored()).slides[0].notes).toBe('Breathe');
    expect(await readLiveState(lastWrite().bytes)).toMatchObject({ file: server.id, savedAs: 2 });
    expect(indexOnSave).toHaveBeenLastCalledWith('user-1', expect.objectContaining({ title: 'Pitch', type: 'slide' }));
    e.unmount();
    expect(notes(await open())[0]).toBe('Breathe');
  });

  it('saves what was typed just before leaving (issue #12), once', async () => {
    const e = await open();
    edit(e, say('last words'));
    e.unmount();
    await waitFor(() => expect(server.writes).toHaveLength(1));
    expect((await stored()).slides[0].notes).toBe('last words');
    await settle(20);
    expect(server.writes).toHaveLength(1);
  });

  it('keeps the edits, says so, and stays unsaved when a save fails', async () => {
    const e = await open();
    server.refuses = new Error('no room');
    edit(e, say('still here'));
    await save(e);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(e.result.current.hasUnsaved()).toBe(true);
    server.refuses = null;
    await save(e);
    expect((await stored()).slides[0].notes).toBe('still here');
    expect(e.result.current.hasUnsaved()).toBe(false);
  });

  it('asks before the window is closed only if nobody has the edits yet', async () => {
    const closing = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const e = await open();
    expect(closing()).toBe(false);
    edit(e, say('on the relay'));
    expect(closing()).toBe(false);
    expect(relay.log.length).toBeGreaterThan(0);
    relay.windows.clear();
    edit(e, say('nowhere'));
    expect(closing()).toBe(true);
    await save(e);
    expect(closing()).toBe(false);
  });

  it('keeps a template a template', async () => {
    Object.assign(server, { name: 'Pitch.potx', mime: POTX_MIME, bytes: seal(await packDeck(DECK, 'template')) });
    const e = await open();
    expect(e.result.current.isTemplate).toBe(true);
    expect(deck(e)).toEqual(DECK);
    edit(e, say('x'));
    await save(e);
    expect(lastWrite().name).toBe('Pitch.potx');
    expect(await readPackageKind(lastWrite().bytes, 'slides')).toBe('template');
    expect((await stored()).slides[0].notes).toBe('x');
    // A presentation made from it is the whole deck too, not only what PowerPoint's part of it holds.
    const copy = await setPackageKind(lastWrite().bytes, 'slides', 'document');
    expect((await readPptx(copy)).slides[0].notes).toBe('x');
  });

  it('renames with the extension on, also when left before the title was saved', async () => {
    const e = await open();
    act(() => e.result.current.setTitle('Seed'));
    expect(filesystemApi.updateFile).not.toHaveBeenCalled();
    act(() => e.result.current.saveTitle());
    expect(filesystemApi.updateFile).toHaveBeenLastCalledWith(server.id, { name: 'Seed.pptx' });
    act(() => e.result.current.saveTitle());
    expect(filesystemApi.updateFile).toHaveBeenCalledTimes(1);
    edit(e, say('x'));
    await save(e);
    expect(lastWrite().name).toBe('Seed.pptx');
    act(() => e.result.current.setTitle('Series A'));
    e.unmount();
    expect(filesystemApi.updateFile).toHaveBeenLastCalledWith(server.id, { name: 'Series A.pptx' });
  });
});

describe('a deck saved when the slides held only part of it', () => {
  const plainer = () => packDeck({ ...DECK, slides: DECK.slides.map((slide) => ({ ...slide, elements: [], notes: '' })) });

  it('opens complete, and is stored without the second copy by its next save', async () => {
    server.bytes = seal(await packNeutrinoModel(await plainer(), 'slides', JSON.stringify(DECK)));
    const e = await open();
    expect(deck(e)).toEqual(DECK);
    edit(e, say('x'));
    await save(e);
    expect(await readNeutrinoModel(lastWrite().bytes, 'slides')).toBeNull();
    expect(await stored()).toEqual(say('x')(DECK));
  });
});

describe('two windows on one presentation', () => {
  it('see each other’s edits, and each other', async () => {
    const [a, b] = [await open(), await open()];
    act(() => a.result.current.showsSlide('here'));
    edit(a, say('from a'));
    edit(b, say('from b', 1));
    await waitFor(() => expect(notes(b)[0]).toBe('from a'));
    await waitFor(() => expect(notes(a)[1]).toBe('from b'));
    await waitFor(() => expect(b.result.current.remoteUsers).toEqual([expect.objectContaining({ name: 'Me', slideId: 'here' })]));
    // What somebody else did is theirs to save.
    await save(a);
    await save(b);
    expect((await stored()).slides.slice(0, 2).map((s) => s.notes)).toEqual(['from a', 'from b']);
    expect(toast.error).not.toHaveBeenCalled();
    expect(b.result.current.guard.hasConflict).toBe(false);
  });

  it('merge a save that was refused, without the relay', async () => {
    const [a, b] = [await open(), await open()];
    relay.windows.clear();
    edit(a, say('from a'));
    await save(a);
    edit(b, say('from b', 1));
    await save(b);
    expect((await stored()).slides.slice(0, 2).map((s) => s.notes)).toEqual(['from a', 'from b']);
    expect(notes(b).slice(0, 2)).toEqual(['from a', 'from b']);
  });

  it('take up a deck a phone saved, and make the unsaved edits again on it', async () => {
    const [a, b] = [await open(), await open()];
    const phone = say('from the phone', 1)(DECK);
    writeElsewhere(await packDeck({ ...phone, slides: phone.slides.slice(0, 3) }));
    edit(a, (d) => ({
      ...d, slides: d.slides.map((s, i) => (i === 0 ? { ...s, elements: s.elements.map((el, j) => (j === 0 ? { ...el, content: 'New name' } as TextElement : el)) } : s)),
    }));
    await save(a);
    for (const e of [a, b]) {
      await waitFor(() => {
        expect(deck(e).slides).toHaveLength(3);
        expect(notes(e)[1]).toBe('from the phone');
        expect(deck(e).slides[0].elements[0]).toMatchObject({ content: 'New name' });
      });
    }
    expect((await stored()).slides).toEqual(deck(a).slides);
    expect(a.result.current.guard.hasConflict).toBe(false);
  });

  it('show a blank slide when each deleted the one the other kept', async () => {
    writeElsewhere(await packDeck({ ...DECK, slides: DECK.slides.slice(0, 2) }));
    const [a, b] = [await open(), await open()];
    act(() => {
      a.result.current.apply((d) => ({ ...d, slides: [d.slides[0]] }));
      b.result.current.apply((d) => ({ ...d, slides: [d.slides[1]] }));
    });
    await settle(1_200);
    expect(deck(a).slides).toHaveLength(1);
    edit(a, say('go on'));
    await waitFor(() => expect(notes(b)).toEqual(['go on']));
    expect(unseal(server.bytes)).toBeTruthy();
  });
});

describe('undo and redo', () => {
  /** Past the time in which changes are one step. */
  const pause = () => act(() => new Promise<void>((r) => { setTimeout(r, 550); }));

  it('takes changes back one at a time, says which slide each was on, and does them again', async () => {
    const e = await open();
    expect(e.result.current).toMatchObject({ canUndo: false, canRedo: false });
    const [first, second] = DECK.slides;
    act(() => e.result.current.showsSlide(first.id));
    edit(e, say('one'));
    await pause();
    act(() => e.result.current.showsSlide(second.id));
    edit(e, (d) => ({ ...d, slides: d.slides.filter((s) => s.id !== second.id) }));
    expect(deck(e).slides).toHaveLength(DECK.slides.length - 1);

    let on: string | null = null;
    act(() => { on = e.result.current.undo(); });
    expect(on).toBe(second.id);
    expect(deck(e).slides).toEqual(DECK.slides.map((s, i) => (i === 0 ? { ...s, notes: 'one' } : s)));
    act(() => { on = e.result.current.undo(); });
    expect(on).toBe(first.id);
    expect(deck(e)).toEqual(DECK);
    expect(e.result.current).toMatchObject({ canUndo: false, canRedo: true });
    act(() => { expect(e.result.current.undo()).toBeNull(); });

    act(() => { e.result.current.redo(); });
    expect(notes(e)[0]).toBe('one');
    await save(e);
    expect((await stored()).slides[0].notes).toBe('one');
  });

  it('leaves what somebody else did, and what nobody did', async () => {
    const [a, b] = [await open(), await open()];
    edit(a, say('mine'));
    edit(b, say('theirs', 1));
    await settle();
    await pause();
    act(() => a.result.current.apply(say('by itself', 2), true));
    act(() => { a.result.current.undo(); });
    const left = [DECK.slides[0].notes, 'theirs', 'by itself'];
    expect(notes(a).slice(0, 3)).toEqual(left);
    await waitFor(() => expect(notes(b).slice(0, 3)).toEqual(left));
    expect(a.result.current.canUndo).toBe(false);
  });
});
