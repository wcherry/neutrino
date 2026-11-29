/**
 * The Sheets template gallery: the user's own Excel templates (issue #235) in a
 * section above the 20 built-in starters, in one gallery.
 *
 * `@neutrino/ui` is mocked the same way this repo's other component tests mock
 * it (see EventDetail.test.tsx) so these tests don't depend on framer-motion or
 * portal timing in jsdom — only on the `open`/`onClose` contract
 * `Modal`/`ModalHeader`/`ModalBody` expose.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SheetTemplatePickerModal } from '../../app/(apps)/sheets/editor/components/SheetTemplatePickerModal';
import { SHEET_TEMPLATES } from '../../app/(apps)/sheets/editor/templates/sheetTemplates';

vi.mock('@neutrino/ui', () => ({
    Modal: ({ children, open }: { children: React.ReactNode; open: boolean }) =>
        open ? <div data-testid="modal">{children}</div> : null,
    ModalHeader: ({ title, onClose }: { title?: string; onClose?: () => void }) => (
        <div>
            <span>{title}</span>
            {onClose && <button onClick={onClose}>close</button>}
        </div>
    ),
    ModalBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const listTemplates = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', () => ({ sheetsApi: { listTemplates } }));

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cardButtonFor(name: string): HTMLElement {
    return screen.getByRole('button', { name: new RegExp(escapeRegExp(name)) });
}

function renderPicker(props: Partial<React.ComponentProps<typeof SheetTemplatePickerModal>> = {}) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
        <QueryClientProvider client={qc}>
            <SheetTemplatePickerModal open onClose={vi.fn()} onSelect={vi.fn()} {...props} />
        </QueryClientProvider>,
    );
}

beforeEach(() => {
    vi.clearAllMocks();
    listTemplates.mockResolvedValue({ sheets: [] });
});

describe('SheetTemplatePickerModal', () => {
    it('renders exactly one card per entry in SHEET_TEMPLATES (20 total) when open', () => {
        renderPicker();
        // getByRole throws unless exactly one match, so this loop also proves
        // there is no ambiguity/duplication across the 20 cards.
        for (const t of SHEET_TEMPLATES) {
            expect(cardButtonFor(t.name)).toBeInTheDocument();
        }
        expect(SHEET_TEMPLATES).toHaveLength(20);
    });

    it("renders each template's name and description text", () => {
        renderPicker();
        for (const t of SHEET_TEMPLATES) {
            expect(screen.getByText(t.name)).toBeInTheDocument();
            expect(screen.getByText(t.description)).toBeInTheDocument();
        }
    });

    it('calls onSelect with the corresponding starter when a card is clicked', () => {
        const onSelect = vi.fn();
        renderPicker({ onSelect });
        const target = SHEET_TEMPLATES[3];

        fireEvent.click(cardButtonFor(target.name));

        expect(onSelect).toHaveBeenCalledTimes(1);
        expect(onSelect).toHaveBeenCalledWith({ kind: 'starter', template: target });
    });

    it('disables cards when busy is true, and clicking does not call onSelect', () => {
        const onSelect = vi.fn();
        renderPicker({ onSelect, busy: true });
        const btn = cardButtonFor(SHEET_TEMPLATES[0].name);

        expect(btn).toBeDisabled();
        fireEvent.click(btn);

        expect(onSelect).not.toHaveBeenCalled();
    });

    it('renders no template cards when open is false', () => {
        renderPicker({ open: false });
        for (const t of SHEET_TEMPLATES) {
            expect(screen.queryByText(t.name)).not.toBeInTheDocument();
        }
        expect(listTemplates).not.toHaveBeenCalled();
    });

    it('lists the user\'s own templates above the starters, and picks one by id', async () => {
        listTemplates.mockResolvedValue({ sheets: [{ id: 'tpl-1', title: 'Team budget' }] });
        const onSelect = vi.fn();
        renderPicker({ onSelect });

        const own = await screen.findByRole('button', { name: /Team budget/ });
        const ownHeading = screen.getByRole('heading', { name: 'Your templates' });
        const startersHeading = screen.getByRole('heading', { name: 'Starter templates' });
        // Your templates come first in the gallery.
        expect(ownHeading.compareDocumentPosition(startersHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

        fireEvent.click(own);
        expect(onSelect).toHaveBeenCalledWith({ kind: 'user', id: 'tpl-1', title: 'Team budget' });
    });

    it('shows no section headings when the user has no templates', async () => {
        renderPicker();
        await new Promise(r => setTimeout(r, 0));
        expect(screen.queryByRole('heading', { name: 'Your templates' })).toBeNull();
    });
});
