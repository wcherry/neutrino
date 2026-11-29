'use client';

/**
 * File → Export as… → Excel / PowerPoint template (issue #235), through the same
 * Save As dialog Docs' Word template uses: to Drive, where the template mime
 * type is the whole of what makes it a template — it is listed by New from
 * template and opens back in its editor as itself — or to disk.
 */

import React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useToast } from '@neutrino/ui';
import { useUser } from '@neutrino/auth';
import { uploadDriveFile, isMissingEncryptionKey } from '@/lib/api';
import { ooxmlTemplateMimeFor, withOoxmlExtension, OOXML_TEMPLATE_EXTENSION } from '@/lib/officeFormats';
import { SaveAsDialog, type SaveAsOptions } from '@/components/SaveAsDialog';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';

/** The query each app's template list is cached under. */
export const TEMPLATE_QUERY_KEY = {
  sheets: ['sheet-templates'],
  slides: ['slide-templates'],
} as const;

export interface SaveTemplateAsDialogProps {
  app: 'sheets' | 'slides';
  /** The open file's title, which the template is offered under. */
  title: string;
  /** The open file as a package declaring itself a template. */
  build: () => Promise<Uint8Array>;
  onClose: () => void;
}

export function SaveTemplateAsDialog({ app, title, build, onClose }: SaveTemplateAsDialogProps) {
  const toast = useToast();
  const currentUser = useUser();
  const queryClient = useQueryClient();
  const format = OOXML_TEMPLATE_EXTENSION[app];

  const save = async (opts: SaveAsOptions) => {
    // The template extension whatever was typed: a template under any other
    // name is a file Office refuses to open.
    const filename = withOoxmlExtension(opts.filename.replace(/\.(xlsx|pptx|xltx|potx)$/i, ''), app, { template: true });
    const bytes = await build();
    const blob = new Blob([bytes as unknown as BlobPart], { type: ooxmlTemplateMimeFor(app) });

    if (opts.location === 'drive') {
      // Encrypted like every other Drive file.
      try {
        await uploadDriveFile(new File([blob], filename, { type: blob.type }), currentUser?.id, { folderId: opts.folderId });
      } catch (err) {
        if (isMissingEncryptionKey(err)) {
          toast.warning(ENCRYPTION_WARNING_MESSAGE);
          onClose();
          return;
        }
        throw err;
      }
      queryClient.invalidateQueries({ queryKey: TEMPLATE_QUERY_KEY[app] });
      toast.success(`Saved “${filename}” as a template`);
    } else {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 100);
    }
    onClose();
  };

  return <SaveAsDialog defaultFilename={title || 'Untitled'} format={format} onSave={save} onClose={onClose} />;
}
