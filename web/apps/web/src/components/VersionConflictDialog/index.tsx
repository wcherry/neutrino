'use client';

import { useEffect, useRef } from 'react';
import { Button, Modal, ModalBody, ModalFooter, ModalHeader } from '@neutrino/ui';
import type { ContentVersionGuard } from '@/hooks/useContentVersionGuard';

interface VersionConflictDialogProps {
  guard: ContentVersionGuard;
  /** What the file is called here: "document", "note". */
  noun: string;
  /** Save what is in the editor now. */
  onSave: () => void;
  /**
   * Runs before the page reloads, for an editor that asks about unsaved work on the way out, or that
   * would open the edits kept on this device again.
   */
  onReload?: () => void | Promise<void>;
}

/**
 * Shown when a save was refused because the file changed somewhere else. Saving is off until the
 * user picks a copy, so there is no way to close it without choosing.
 */
export function VersionConflictDialog({ guard, noun, onSave, onReload }: VersionConflictDialogProps) {
  const open = !!guard.hasConflict;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const reloadingRef = useRef(false);

  // Settled by the button, or by hearing that the other copy was a co-editor's save. Either way
  // the edits that were refused still have to be written.
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (wasOpenRef.current && !open) onSaveRef.current();
    wasOpenRef.current = open;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const warn = (e: BeforeUnloadEvent) => { if (!reloadingRef.current) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [open]);

  if (!open) return null;
  return (
    <Modal open onClose={() => {}} size="sm" closeOnBackdrop={false} closeOnEsc={false}>
      <ModalHeader title={`This ${noun} was changed somewhere else`} />
      <ModalBody>
        <p>
          Your latest changes aren’t saved. Reload to get the other copy and lose them, or keep
          your copy. If you keep yours, the other one stays in the version history.
        </p>
      </ModalBody>
      <ModalFooter>
        <Button
          variant="secondary"
          onClick={async () => {
            reloadingRef.current = true;
            await onReload?.();
            window.location.reload();
          }}
        >
          Reload
        </Button>
        <Button onClick={() => guard.keepMine()}>Keep my copy</Button>
      </ModalFooter>
    </Modal>
  );
}
