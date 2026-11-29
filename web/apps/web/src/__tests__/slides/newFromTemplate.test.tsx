/**
 * Slides' New from template (issue #235): the user's own `.potx` templates and
 * the built-in starter decks in one gallery.
 *
 * A starter is written straight into the new deck as its first body — the same
 * PowerPoint-plus-model package an autosave writes — sealed under a key minted
 * for it, so these check that order and that nothing is created without a key.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

vi.mock('@neutrino/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@neutrino/ui')>()),
  Modal: ({ children, open }: { children: React.ReactNode; open: boolean }) => (open ? <div>{children}</div> : null),
  ModalHeader: ({ title }: { title?: string }) => <div>{title}</div>,
  ModalBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ModalFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  useToast: () => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'user-1' }) }));

const api = vi.hoisted(() => ({
  slidesApi: { listTemplates: vi.fn(), createSlide: vi.fn() },
  mintFileKey: vi.fn(),
  canEncryptFor: vi.fn(),
  driveAutosaveEncryptedBytes: vi.fn(),
}));
vi.mock('@/lib/api', () => api);

const createFromTemplate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/officeTemplates', () => ({
  createFromTemplate,
  TemplateEncryptionUnavailableError: class TemplateEncryptionUnavailableError extends Error {},
}));

const DECK = new Uint8Array([1, 1]);
const PACKAGE = new Uint8Array([2, 2]);
const exportAsPptxBytes = vi.hoisted(() => vi.fn());
vi.mock('../../app/(apps)/slides/editor/pptxExport', () => ({ exportAsPptxBytes }));
const packNeutrinoModel = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ooxmlContainer', () => ({ packNeutrinoModel }));

// The thumbnail draws a whole slide; what it shows is not what this is about.
vi.mock('../../app/(apps)/slides/editor/SlideThumbnail', () => ({ default: () => <div data-testid="thumb" /> }));

import {
  NewSlideFromTemplateModal,
  createDeckFromStarter,
} from '../../app/(apps)/slides/NewSlideFromTemplateModal';
import { SLIDE_STARTER_TEMPLATES } from '../../app/(apps)/slides/editor/slideStarterTemplates';
import { TemplateEncryptionUnavailableError } from '@/lib/officeTemplates';

const KEY = new Uint8Array([9]);

beforeEach(() => {
  vi.clearAllMocks();
  api.slidesApi.listTemplates.mockResolvedValue({ slides: [] });
  api.slidesApi.createSlide.mockResolvedValue({ id: 'new-deck' });
  api.canEncryptFor.mockResolvedValue(true);
  api.mintFileKey.mockResolvedValue(KEY);
  api.driveAutosaveEncryptedBytes.mockResolvedValue({});
  exportAsPptxBytes.mockResolvedValue(DECK);
  packNeutrinoModel.mockResolvedValue(PACKAGE);
  createFromTemplate.mockResolvedValue('copied-deck');
});

describe('the starter decks', () => {
  it('each build a deck with a cover and slides of their own', () => {
    expect(SLIDE_STARTER_TEMPLATES.map(t => t.id)).toEqual(['pitch-deck', 'project-status', 'lesson', 'team-meeting']);
    for (const starter of SLIDE_STARTER_TEMPLATES) {
      const deck = starter.build();
      expect(deck.slides.length).toBeGreaterThanOrEqual(4);
      expect(deck.theme.name).toBeTruthy();
      for (const slide of deck.slides) {
        expect(slide.elements.length).toBeGreaterThan(0);
      }
    }
  });

  it('share no ids between two decks made from the same starter', () => {
    const ids = (deck: ReturnType<typeof SLIDE_STARTER_TEMPLATES[0]['build']>) =>
      deck.slides.flatMap(s => [s.id, ...s.elements.map(e => e.id)]);
    const a = new Set(ids(SLIDE_STARTER_TEMPLATES[0].build()));
    for (const id of ids(SLIDE_STARTER_TEMPLATES[0].build())) expect(a.has(id)).toBe(false);
  });
});

describe('createDeckFromStarter', () => {
  it('writes the starter as the new deck\'s first body, sealed under a key of its own', async () => {
    const starter = SLIDE_STARTER_TEMPLATES[0];
    const id = await createDeckFromStarter('user-1', starter, 'Seed round', 'folder-1');

    expect(id).toBe('new-deck');
    expect(api.slidesApi.createSlide).toHaveBeenCalledWith({ title: 'Seed round', folderId: 'folder-1' });
    expect(api.mintFileKey).toHaveBeenCalledWith('user-1', 'new-deck');
    // The model rides in the package beside the PowerPoint deck.
    const [deck, app, model] = packNeutrinoModel.mock.calls[0];
    expect(deck).toBe(DECK);
    expect(app).toBe('slides');
    expect(JSON.parse(model).slides).toHaveLength(starter.build().slides.length);
    expect(api.driveAutosaveEncryptedBytes).toHaveBeenCalledWith('new-deck', PACKAGE, 'Seed round.pptx', KEY);
  });

  it('creates nothing when the session cannot encrypt', async () => {
    api.canEncryptFor.mockResolvedValue(false);
    await expect(createDeckFromStarter('user-1', SLIDE_STARTER_TEMPLATES[1], 'X'))
      .rejects.toBeInstanceOf(TemplateEncryptionUnavailableError);
    expect(api.slidesApi.createSlide).not.toHaveBeenCalled();
  });
});

function renderModal() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <NewSlideFromTemplateModal onClose={vi.fn()} />
    </QueryClientProvider>,
  );
}

describe('NewSlideFromTemplateModal', () => {
  it('offers the starters, and points at Export as template when there are no templates yet', async () => {
    renderModal();
    expect(await screen.findByTestId('slide-templates-empty')).toBeInTheDocument();
    for (const starter of SLIDE_STARTER_TEMPLATES) {
      expect(screen.getByRole('button', { name: new RegExp(starter.name) })).toBeInTheDocument();
    }
  });

  it('makes a deck from a starter under the name given', async () => {
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: /Pitch deck/ }));
    fireEvent.change(screen.getByDisplayValue('Pitch deck'), { target: { value: 'Seed round' } });
    fireEvent.click(screen.getByRole('button', { name: /create/i }));

    await waitFor(() => expect(push).toHaveBeenCalledWith('/slides/editor?id=new-deck'));
    expect(api.slidesApi.createSlide).toHaveBeenCalledWith({ title: 'Seed round', folderId: null });
    expect(createFromTemplate).not.toHaveBeenCalled();
  });

  it('makes a copy of the user\'s own template', async () => {
    api.slidesApi.listTemplates.mockResolvedValue({ slides: [{ id: 'potx-1', title: 'Board update' }] });
    renderModal();
    fireEvent.click(await screen.findByRole('button', { name: /Board update/ }));
    fireEvent.click(screen.getByRole('button', { name: /create/i }));

    await waitFor(() => expect(push).toHaveBeenCalledWith('/slides/editor?id=copied-deck'));
    expect(createFromTemplate).toHaveBeenCalledWith({
      app: 'slides', userId: 'user-1', templateId: 'potx-1', title: 'Board update', folderId: undefined,
    });
  });
});
