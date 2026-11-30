'use client';

/**
 * Sheets' New from template, whole: the gallery, then a name, then the new
 * spreadsheet (issue #235). Shared by the editor's File → New → Template and the
 * `/sheets` library, which is why it lives beside the page rather than inside
 * `editor/`.
 *
 * The two kinds of template are made differently, and both end in the editor:
 *
 * - **A starter** is a `SheetFile` built in code. The new spreadsheet is created
 *   empty and the model is parked in `sessionStorage` for the editor to apply on
 *   load, as File → New → Template always did.
 * - **The user's own template** is an `.xltx` in their Drive, which only the
 *   browser can open; `createFromTemplate` copies its package into a new,
 *   freshly keyed `.xlsx`.
 */

import React, { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Modal, ModalBody, ModalFooter, ModalHeader, TextInput, useToast } from '@neutrino/ui';
import { useUser } from '@neutrino/auth';
import { sheetsApi } from '@/lib/api';
import { createFromTemplate, TemplateEncryptionUnavailableError } from '@/lib/officeTemplates';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';
import { SheetTemplatePickerModal, type PickedSheetTemplate } from './editor/components/SheetTemplatePickerModal';

import { STARTER_TEMPLATE_KEY } from './starterTemplateKey';

export { STARTER_TEMPLATE_KEY };

export interface NewSheetFromTemplateModalProps {
  onClose: () => void;
  /** Folder the new spreadsheet is created in; My Drive when omitted. */
  folderId?: string | null;
}

export function NewSheetFromTemplateModal({ onClose, folderId }: NewSheetFromTemplateModalProps) {
  const currentUser = useUser();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [pick, setPick] = useState<PickedSheetTemplate | null>(null);
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);

  const choose = (next: PickedSheetTemplate) => {
    setPick(next);
    setTitle(next.kind === 'starter' ? next.template.name : next.title);
  };

  const create = async () => {
    const name = title.trim();
    if (!pick || !name || creating) return;
    setCreating(true);
    try {
      let id: string;
      if (pick.kind === 'starter') {
        id = (await sheetsApi.createSheet({ title: name, folderId: folderId ?? null })).id;
        try {
          sessionStorage.setItem(STARTER_TEMPLATE_KEY(id), JSON.stringify(pick.template.build()));
        } catch {
          // sessionStorage unavailable — the spreadsheet still opens, just blank.
        }
      } else {
        id = await createFromTemplate({
          app: 'sheets', userId: currentUser?.id, templateId: pick.id, title: name, folderId,
        });
      }
      queryClient.invalidateQueries({ queryKey: ['file-library'] });
      // A full navigation, not router.push: from inside the editor this is the
      // same pathname with a different ?id=, which the App Router reconciles as
      // the same editor instance, and the load that applies a starter only runs
      // on mount.
      window.location.href = `/sheets/editor?id=${id}`;
    } catch (err) {
      if (err instanceof TemplateEncryptionUnavailableError) toast.warning(ENCRYPTION_WARNING_MESSAGE);
      else toast.error('Could not create a spreadsheet from this template');
      setCreating(false);
    }
  };

  if (!pick) {
    return <SheetTemplatePickerModal open onClose={onClose} onSelect={choose} />;
  }

  return (
    <Modal open onClose={onClose} size="sm">
      <ModalHeader title="New spreadsheet" onClose={onClose} />
      <ModalBody>
        <TextInput
          label="Name"
          value={title}
          onChange={e => setTitle(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') void create(); }}
          onFocus={e => e.target.select()}
          autoFocus
          fullWidth
        />
      </ModalBody>
      <ModalFooter>
        <Button type="button" variant="ghost" onClick={() => setPick(null)} disabled={creating}>Back</Button>
        <Button type="button" onClick={() => void create()} disabled={!title.trim() || creating}>
          {creating ? 'Creating…' : 'Create'}
        </Button>
      </ModalFooter>
    </Modal>
  );
}
