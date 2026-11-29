/**
 * Sheets' New from template, end to end within the modal (issue #235): pick, name,
 * create. A starter is created empty with its model parked for the editor to
 * apply on load; the user's own `.xltx` is copied by `createFromTemplate`. The
 * editor's File → New → Template opens the same modal (`ExportDialogs`).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SHEET_TEMPLATES } from '../../app/(apps)/sheets/editor/templates/sheetTemplates';

vi.mock('@neutrino/ui', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@neutrino/ui')>()),
    Modal: ({ children, open }: { children: React.ReactNode; open: boolean }) =>
        open ? <div data-testid="modal">{children}</div> : null,
    ModalHeader: ({ title }: { title?: string }) => <div><span>{title}</span></div>,
    ModalBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    ModalFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    useToast: () => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'user-1' }) }));

const api = vi.hoisted(() => ({
    sheetsApi: { listTemplates: vi.fn(), createSheet: vi.fn() },
}));
vi.mock('@/lib/api', () => api);

const createFromTemplate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/officeTemplates', () => ({
    createFromTemplate,
    TemplateEncryptionUnavailableError: class extends Error {},
}));

vi.mock('../../app/(apps)/drive/ShareDialog', () => ({ ShareDialog: () => null }));

import { NewSheetFromTemplateModal, STARTER_TEMPLATE_KEY } from '../../app/(apps)/sheets/NewSheetFromTemplateModal';
import { ExportDialogs } from '../../app/(apps)/sheets/editor/components/ExportDialogs';

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function withQuery(node: React.ReactNode) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return <QueryClientProvider client={qc}>{node}</QueryClientProvider>;
}

const realLocation = window.location;

beforeEach(() => {
    vi.clearAllMocks();
    api.sheetsApi.listTemplates.mockResolvedValue({ sheets: [{ id: 'tpl-1', title: 'Team budget' }] });
    api.sheetsApi.createSheet.mockResolvedValue({ id: 'new-sheet' });
    createFromTemplate.mockResolvedValue('copied-sheet');
    // The modal ends in a full navigation, which jsdom does not implement.
    Object.defineProperty(window, 'location', { value: { href: '' }, writable: true, configurable: true });
});

afterEach(() => {
    Object.defineProperty(window, 'location', { value: realLocation, writable: true, configurable: true });
    sessionStorage.clear();
});

describe('New spreadsheet from template', () => {
    it('makes a starter: names it after the starter, creates it, and parks the model for the editor', async () => {
        render(withQuery(<NewSheetFromTemplateModal onClose={vi.fn()} />));
        const target = SHEET_TEMPLATES[0];

        fireEvent.click(screen.getByRole('button', { name: new RegExp(escapeRegExp(target.name)) }));
        expect(screen.getByDisplayValue(target.name)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(window.location.href).toBe('/sheets/editor?id=new-sheet'));
        expect(api.sheetsApi.createSheet).toHaveBeenCalledWith({ title: target.name, folderId: null });
        expect(JSON.parse(sessionStorage.getItem(STARTER_TEMPLATE_KEY('new-sheet'))!)).toEqual(
            JSON.parse(JSON.stringify(target.build())),
        );
        expect(createFromTemplate).not.toHaveBeenCalled();
    });

    it('makes a copy of the user\'s own template under the name given', async () => {
        render(withQuery(<NewSheetFromTemplateModal onClose={vi.fn()} folderId="folder-9" />));

        fireEvent.click(await screen.findByRole('button', { name: /Team budget/ }));
        fireEvent.change(screen.getByDisplayValue('Team budget'), { target: { value: '  May budget ' } });
        fireEvent.click(screen.getByRole('button', { name: /create/i }));

        await waitFor(() => expect(window.location.href).toBe('/sheets/editor?id=copied-sheet'));
        expect(createFromTemplate).toHaveBeenCalledWith({
            app: 'sheets', userId: 'user-1', templateId: 'tpl-1', title: 'May budget', folderId: 'folder-9',
        });
        expect(api.sheetsApi.createSheet).not.toHaveBeenCalled();
    });

    it('opens from the editor\'s File → New → Template', async () => {
        render(withQuery(
            <ExportDialogs {...({
                hamburgerDialog: 'new-template-gallery',
                setHamburgerDialog: vi.fn(),
                hamburgerDeleteConfirm: false,
                setHamburgerDeleteConfirm: vi.fn(),
                sheetId: 'sheet-1',
                title: 'Untitled',
                sheetNames: ['Sheet 1'],
                csvExportOptions: null, setCsvExportOptions: vi.fn(), doExportCsv: vi.fn(),
                xlsxExportOptions: null, setXlsxExportOptions: vi.fn(), doExportXlsx: vi.fn(),
                printOptions: null, setPrintOptions: vi.fn(), doPrint: vi.fn(),
                htmlExportOptions: null, setHtmlExportOptions: vi.fn(), doExportHtml: vi.fn(),
                onCreateNew: vi.fn(), onDuplicate: vi.fn(), onDelete: vi.fn(),
                onImportSheet: vi.fn(), onImportTab: vi.fn(),
            } as unknown as React.ComponentProps<typeof ExportDialogs>)} />,
        ));
        expect(await screen.findByRole('button', { name: /Team budget/ })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: new RegExp(escapeRegExp(SHEET_TEMPLATES[0].name)) })).toBeInTheDocument();
    });
});
