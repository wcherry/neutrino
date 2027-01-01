'use client';

import { Button, Modal, ModalBody, ModalFooter, ModalHeader } from '@neutrino/ui';

/** Signing out deletes this device's copies, and these edits are nowhere else. */
export function SignOutWithUnsentDialog({ names, onCancel, onConfirm }: {
  names: string[];
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal open onClose={onCancel} size="sm">
      <ModalHeader title="Some changes haven’t been sent" />
      <ModalBody>
        <p>These files have changes that are only on this device. Signing out deletes them:</p>
        <ul>{names.map((name, i) => <li key={i}>{name}</li>)}</ul>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onCancel}>Stay signed in</Button>
        <Button variant="danger" onClick={onConfirm}>Sign out and lose them</Button>
      </ModalFooter>
    </Modal>
  );
}
