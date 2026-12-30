/** The question asked when a file changed somewhere else (issue #413). */

import { describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ApiClientError } from '@neutrino/api-core';
import { useContentVersionGuard, type ContentVersionGuard } from '@/hooks/useContentVersionGuard';
import { VersionConflictDialog } from '@/components/VersionConflictDialog';

let guard: ContentVersionGuard;
const onSave = vi.fn();

function Editor() {
  guard = useContentVersionGuard(1);
  return <VersionConflictDialog guard={guard} noun="note" onSave={onSave} />;
}

function openDialog() {
  onSave.mockReset();
  render(<Editor />);
  expect(screen.queryByRole('dialog')).toBeNull();
  act(() => { guard.handleError(new ApiClientError(409, 'CONTENT_VERSION_CONFLICT', 'stale')); });
}

const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

describe('VersionConflictDialog', () => {
  it('saves over the other copy only when asked to keep this one', () => {
    openDialog();
    expect(screen.getByText('This note was changed somewhere else')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    onSave.mockImplementation(() => expect(guard.check()).toEqual({ force: true }));
    fireEvent.click(screen.getByText('Keep my copy'));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('cannot be closed without choosing', () => {
    openDialog();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    fireEvent.click(screen.getByRole('dialog'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(guard.inConflict()).toBe(true);
  });

  it('asks before the page is closed, until it is settled', () => {
    openDialog();
    expect(unload()).toBe(false);
    fireEvent.click(screen.getByText('Keep my copy'));
    expect(unload()).toBe(true);
  });

  it('goes away, and saves normally, when it was a co-editor after all', () => {
    openDialog();
    onSave.mockImplementation(() => expect(guard.check()).toEqual({ expectedContentVersion: 2 }));
    act(() => guard.peerSaved(2, 1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});
