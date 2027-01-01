'use client';

/**
 * What to expect before the browser's own folder warning (#330).
 *
 * Chrome, Edge and Firefox answer a folder input with "Upload 1,775 files to this site?". A page
 * can't reword or skip that, and at this point nothing is uploaded, so this says so first.
 */

import React, { useState } from 'react';
import { Button, Checkbox, Modal, ModalBody, ModalFooter, ModalHeader } from '@neutrino/ui';
import styles from './LocalImport.module.css';

export interface FolderPickNoteProps {
  open: boolean;
  onClose(): void;
  /** Called from the click itself, which the browser requires before it opens a picker. */
  onContinue(dontShowAgain: boolean): void;
}

export function FolderPickNote({ open, onClose, onContinue }: FolderPickNoteProps) {
  const [dontShowAgain, setDontShowAgain] = useState(false);
  return (
    <Modal open={open} onClose={onClose} size="sm">
      <ModalHeader>Your browser may mention uploading</ModalHeader>
      <ModalBody>
        <div className={styles.pickNote}>
          <p>
            After you choose a folder, your browser may ask whether to upload its files to this site. That only lets
            Neutrino look at what is in the folder.
          </p>
          <p>Nothing is uploaded until you have seen what was found and pressed Import.</p>
          <p>Dragging the folder onto the import area skips the question.</p>
          <Checkbox
            label="Don’t show this again on this device"
            checked={dontShowAgain}
            onChange={(e) => setDontShowAgain(e.target.checked)}
          />
        </div>
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={() => onContinue(dontShowAgain)}>Continue</Button>
      </ModalFooter>
    </Modal>
  );
}
