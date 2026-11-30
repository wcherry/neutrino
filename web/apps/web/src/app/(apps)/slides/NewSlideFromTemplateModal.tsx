'use client';

/**
 * Slides' New from template (issue #235): the user's own PowerPoint templates
 * (`.potx` in their Drive) and the built-in starter decks in one gallery, then
 * a name, then the new presentation. Shared by the editor's File menu and the
 * `/slides` library, which is why it lives beside the page.
 *
 * Both kinds end as a new deck sealed under a key of its own:
 *
 * - **The user's template** only the browser can open; `createFromTemplate`
 *   copies its package into a new `.pptx`.
 * - **A starter** is a presentation built in code, written as the new deck's
 *   first body — the same package an autosave writes, PowerPoint deck and the
 *   editor's own model together, so nothing distinguishes it from a deck made
 *   by hand.
 */

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Presentation } from 'lucide-react';
import { Button, Modal, ModalBody, ModalFooter, ModalHeader, TextInput, useToast } from '@neutrino/ui';
import { useUser } from '@neutrino/auth';
import { slidesApi, mintFileKey, canEncryptFor, driveAutosaveEncryptedBytes } from '@/lib/api';
import { withOoxmlExtension } from '@/lib/officeFormats';
import { packNeutrinoModel } from '@/lib/ooxmlContainer';
import { createFromTemplate, TemplateEncryptionUnavailableError } from '@/lib/officeTemplates';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';
import SlideThumbnail from './editor/SlideThumbnail';
import { SLIDE_STARTER_TEMPLATES, type SlideStarterTemplate } from './editor/slideStarterTemplates';
import styles from './NewSlideFromTemplateModal.module.css';

type Pick =
  | { kind: 'starter'; template: SlideStarterTemplate }
  | { kind: 'user'; id: string; title: string };

/**
 * Create a presentation holding `starter`, sealed, and return its id. Checked
 * for encryption first, so a locked vault leaves no empty deck behind.
 */
export async function createDeckFromStarter(
  userId: string | null | undefined,
  starter: SlideStarterTemplate,
  title: string,
  folderId?: string | null,
): Promise<string> {
  if (!userId || !(await canEncryptFor(userId))) throw new TemplateEncryptionUnavailableError();
  const presentation = starter.build();
  // pptxgenjs is loaded only when a deck is actually being written.
  const { exportAsPptxBytes } = await import('./editor/pptxExport');
  const deck = await exportAsPptxBytes(presentation);
  const bytes = await packNeutrinoModel(deck, 'slides', JSON.stringify(presentation));
  const created = await slidesApi.createSlide({ title, folderId: folderId ?? null });
  const dek = await mintFileKey(userId, created.id);
  await driveAutosaveEncryptedBytes(created.id, bytes, withOoxmlExtension(title, 'slides'), dek);
  return created.id;
}

export interface NewSlideFromTemplateModalProps {
  onClose: () => void;
  /** Folder the new presentation is created in; My Drive when omitted. */
  folderId?: string | null;
}

export function NewSlideFromTemplateModal({ onClose, folderId }: NewSlideFromTemplateModalProps) {
  const router = useRouter();
  const currentUser = useUser();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [pick, setPick] = useState<Pick | null>(null);
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);

  const { data } = useQuery({
    queryKey: ['slide-templates'],
    queryFn: () => slidesApi.listTemplates(),
    staleTime: 0,
  });
  const own = data?.slides ?? [];

  const choose = (next: Pick) => {
    setPick(next);
    setTitle(next.kind === 'starter' ? next.template.name : next.title);
  };

  const create = async () => {
    const name = title.trim();
    if (!pick || !name || creating) return;
    setCreating(true);
    try {
      const id = pick.kind === 'starter'
        ? await createDeckFromStarter(currentUser?.id, pick.template, name, folderId)
        : await createFromTemplate({ app: 'slides', userId: currentUser?.id, templateId: pick.id, title: name, folderId });
      queryClient.invalidateQueries({ queryKey: ['file-library'] });
      queryClient.invalidateQueries({ queryKey: ['slides'] });
      router.push(`/slides/editor?id=${id}`);
    } catch (err) {
      if (err instanceof TemplateEncryptionUnavailableError) toast.warning(ENCRYPTION_WARNING_MESSAGE);
      else toast.error('Could not create a presentation from this template');
      setCreating(false);
    }
  };

  if (pick) {
    return (
      <Modal open onClose={onClose} size="sm">
        <ModalHeader title="New presentation" onClose={onClose} />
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

  return (
    <Modal open onClose={onClose} size="xl">
      <ModalHeader title="New from template" onClose={onClose} />
      <ModalBody>
        <section aria-labelledby="slide-templates-own">
          <h3 id="slide-templates-own" className={styles.sectionTitle}>Your templates</h3>
          {own.length === 0 ? (
            <p className={styles.note} data-testid="slide-templates-empty">
              You have no templates yet. Open a presentation and choose{' '}
              <strong>File → Export as… → PowerPoint template (.potx)</strong>, saving it to Drive.
            </p>
          ) : (
            <div className={styles.grid}>
              {own.map(t => (
                <button key={t.id} type="button" className={styles.card} onClick={() => choose({ kind: 'user', id: t.id, title: t.title })}>
                  <div className={`${styles.preview} ${styles.ownPreview}`} aria-hidden="true">
                    <Presentation size={28} />
                  </div>
                  <div className={styles.cardName}>{t.title}</div>
                  <div className={styles.cardDesc}>PowerPoint template</div>
                </button>
              ))}
            </div>
          )}
        </section>
        <section aria-labelledby="slide-templates-starters">
          <h3 id="slide-templates-starters" className={styles.sectionTitle}>Starter templates</h3>
          <div className={styles.grid}>
            {SLIDE_STARTER_TEMPLATES.map(template => (
              <StarterCard key={template.id} template={template} onPick={() => choose({ kind: 'starter', template })} />
            ))}
          </div>
        </section>
      </ModalBody>
    </Modal>
  );
}

function StarterCard({ template, onPick }: { template: SlideStarterTemplate; onPick: () => void }) {
  // Built once for the preview; picking builds a fresh copy with its own ids.
  const [cover] = useState(() => template.build().slides[0]);
  return (
    <button type="button" className={styles.card} onClick={onPick}>
      <div className={styles.preview} aria-hidden="true">
        <SlideThumbnail slide={cover} />
      </div>
      <div className={styles.cardName}>{template.name}</div>
      <div className={styles.cardDesc}>{template.description}</div>
    </button>
  );
}
