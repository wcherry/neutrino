import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

let unlocked = false;
const lockListeners = new Set<() => void>();
const query = vi.fn();

vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'user-1' }) }));
vi.mock('@neutrino/e2e-crypto', () => ({
  loadKeyPair: () => (unlocked ? { publicKey: new Uint8Array(32) } : null),
  subscribeToLockState: (l: () => void) => { lockListeners.add(l); return () => lockListeners.delete(l); },
}));
vi.mock('@neutrino/search', () => ({ IndexEngine: class { query = query; } }));
vi.mock('@/hooks/useClientSearch', () => ({ docTypeLabel: () => 'Note', MIN_SEARCH_LENGTH: 3 }));
vi.mock('@/hooks/useSearchIndexUpdates', () => ({ useSearchIndexUpdates: () => {} }));

import SearchPage from '../../app/(apps)/search/page';

beforeEach(() => {
  unlocked = false;
  query.mockReset().mockResolvedValue([{ docId: 'n1', title: 'Pulsar notes', type: 'note', score: 1 }]);
});

describe('the search page', () => {
  it('finds what was typed before the keyring was unlocked, once it is', async () => {
    render(<SearchPage />);
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'pulsar' } });
    expect(await screen.findByText(/No results for/)).toBeTruthy();
    expect(query).not.toHaveBeenCalled();

    unlocked = true;
    await act(async () => { lockListeners.forEach((l) => l()); });
    expect(await screen.findByText('Pulsar notes')).toBeTruthy();
  });
});
