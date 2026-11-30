/**
 * Starting a document from a template (issue #128).
 *
 * The copy is format-generic and lives in `officeTemplates.ts`, which Sheets
 * and Slides use too (issue #235); this is its Docs spelling, kept for the
 * callers that already use it.
 */

import { createFromTemplate } from '@/lib/officeTemplates';

export { TemplateEncryptionUnavailableError, readTemplatePackage } from '@/lib/officeTemplates';

export interface CreateDocFromTemplateOptions {
  userId: string | null | undefined;
  templateId: string;
  /** The new document's title, without an extension. */
  title: string;
  folderId?: string | null;
}

/** Create a new document holding `templateId`'s content, and return its id. */
export function createDocFromTemplate(opts: CreateDocFromTemplateOptions): Promise<string> {
  return createFromTemplate({ app: 'docs', ...opts });
}
