'use client';

import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Table2 } from 'lucide-react';
import { Modal, ModalHeader, ModalBody } from '@neutrino/ui';
import { sheetsApi } from '@/lib/api';
import { SHEET_TEMPLATES, type SheetTemplate } from '../templates/sheetTemplates';
import { MiniGridPreview } from './MiniGridPreview';
import styles from './SheetTemplatePickerModal.module.css';

/**
 * What the gallery picked: one of the built-in starters, or one of the user's
 * own Excel templates (`.xltx` in their Drive, issue #235).
 */
export type PickedSheetTemplate =
    | { kind: 'starter'; template: SheetTemplate }
    | { kind: 'user'; id: string; title: string };

interface SheetTemplatePickerModalProps {
    open: boolean;
    onClose: () => void;
    onSelect: (pick: PickedSheetTemplate) => void;
    busy?: boolean;
}

/**
 * The one Sheets template gallery (issue #235): the user's own templates first,
 * when there are any, then the built-in starters. There is deliberately no
 * second picker for user templates — both kinds lead to the same "name it" step.
 */
export function SheetTemplatePickerModal({ open, onClose, onSelect, busy }: SheetTemplatePickerModalProps) {
    const { data } = useQuery({
        queryKey: ['sheet-templates'],
        queryFn: () => sheetsApi.listTemplates(),
        enabled: open,
        staleTime: 0,
    });
    const own = data?.sheets ?? [];

    return (
        <Modal open={open} onClose={onClose} size="xl">
            <ModalHeader title="New from template" onClose={onClose} />
            <ModalBody>
                {own.length > 0 && (
                    <section aria-labelledby="sheet-templates-own">
                        <h3 id="sheet-templates-own" className={styles.sectionTitle}>Your templates</h3>
                        <div className={styles.grid}>
                            {own.map((t) => (
                                <button
                                    key={t.id}
                                    type="button"
                                    className={styles.card}
                                    disabled={busy}
                                    onClick={() => onSelect({ kind: 'user', id: t.id, title: t.title })}
                                >
                                    <div className={`${styles.previewWrap} ${styles.ownPreview}`} aria-hidden="true">
                                        <Table2 size={28} />
                                    </div>
                                    <div className={styles.cardName}>{t.title}</div>
                                    <div className={styles.cardDesc}>Excel template</div>
                                </button>
                            ))}
                        </div>
                    </section>
                )}
                <section aria-labelledby="sheet-templates-starters">
                    {own.length > 0 && (
                        <h3 id="sheet-templates-starters" className={styles.sectionTitle}>Starter templates</h3>
                    )}
                    <div className={styles.grid}>
                        {SHEET_TEMPLATES.map((template) => (
                            <button
                                key={template.id}
                                type="button"
                                className={styles.card}
                                disabled={busy}
                                onClick={() => onSelect({ kind: 'starter', template })}
                            >
                                <div className={styles.previewWrap}>
                                    <MiniGridPreview headers={template.preview.headers} rows={template.preview.rows} />
                                </div>
                                <div className={styles.cardName}>{template.name}</div>
                                <div className={styles.cardDesc}>{template.description}</div>
                            </button>
                        ))}
                    </div>
                </section>
            </ModalBody>
        </Modal>
    );
}
