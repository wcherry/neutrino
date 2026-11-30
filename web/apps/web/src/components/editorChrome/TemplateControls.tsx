'use client';

/**
 * What an editor shows while the open file is a template (issues #128, #235):
 * a Template badge beside the title, and a Use template button that makes a new
 * document from it. Sheets and Slides use these; Docs draws its own, which came
 * first and is styled into its classic top bar.
 */

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, useToast } from '@neutrino/ui';
import { useUser } from '@neutrino/auth';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';
import type { OfficeApp } from '@/lib/officeFormats';
import styles from './editorChrome.module.css';

const KIND: Record<OfficeApp, { template: string; file: string }> = {
  docs: { template: 'Word template (.dotx)', file: 'document' },
  sheets: { template: 'Excel template (.xltx)', file: 'spreadsheet' },
  slides: { template: 'PowerPoint template (.potx)', file: 'presentation' },
};

export function TemplateBadge({ app }: { app: OfficeApp }) {
  return (
    <span className={styles.templateBadge} title={`This file is a template: ${KIND[app].template}`}>
      Template
    </span>
  );
}

export interface UseTemplateButtonProps {
  app: OfficeApp;
  /** The open template's file id. */
  templateId: string;
  /** Its title, which the new file starts with. */
  title: string;
  folderId?: string | null;
  /**
   * Writes any unsaved edits first, so the copy is the template as it is on
   * screen — the copy is made from what is stored.
   */
  flush?: () => Promise<unknown>;
}

export function UseTemplateButton({ app, templateId, title, folderId, flush }: UseTemplateButtonProps) {
  const router = useRouter();
  const toast = useToast();
  const currentUser = useUser();
  const [busy, setBusy] = useState(false);

  const use = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await flush?.();
      // Loaded on click: the copy is nothing an open template needs until then.
      const { createFromTemplate } = await import('@/lib/officeTemplates');
      const id = await createFromTemplate({
        app, userId: currentUser?.id, templateId, title: title || `Untitled ${KIND[app].file}`, folderId,
      });
      router.push(`/${app}/editor?id=${id}`);
    } catch (err) {
      if (err instanceof Error && err.name === 'TemplateEncryptionUnavailableError') toast.warning(ENCRYPTION_WARNING_MESSAGE);
      else toast.error(`Could not create a ${KIND[app].file} from this template`);
      setBusy(false);
    }
  };

  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      onClick={() => void use()}
      disabled={busy}
      title={`Create a new ${KIND[app].file} from this template`}
    >
      {busy ? 'Creating…' : 'Use template'}
    </Button>
  );
}
