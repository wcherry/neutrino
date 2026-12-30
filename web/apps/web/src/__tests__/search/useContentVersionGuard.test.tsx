/**
 * Tests for the editor-side stale-save guard.
 *
 * What matters here is the shape of the conversation with the server: assert
 * the revision you last saw, recognise the rejection, and write nothing more
 * until the user says which copy to keep. An overwrite nobody chose is the
 * lost work the guard exists to prevent (issue #413).
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { ApiClientError } from '@neutrino/api-core';
import { PEER_SAVE_WAIT_MS, useContentVersionGuard } from '@/hooks/useContentVersionGuard';

function conflict() {
  return new ApiClientError(409, 'CONTENT_VERSION_CONFLICT', 'changed on the server');
}

describe('useContentVersionGuard', () => {
  it('leaves saves unguarded until a version is known', () => {
    const { result } = renderHook(() => useContentVersionGuard());
    expect(result.current.check()).toBeUndefined();
  });

  it('asserts an initial version when one is supplied', () => {
    const { result } = renderHook(() => useContentVersionGuard(7));
    expect(result.current.check()).toEqual({ expectedContentVersion: 7 });
  });

  it('asserts the newest observed version', () => {
    const { result } = renderHook(() => useContentVersionGuard(1));
    act(() => result.current.observe(4));
    expect(result.current.check()).toEqual({ expectedContentVersion: 4 });
  });

  it('ignores an undefined observation rather than dropping the guard', () => {
    // An endpoint that does not report a version must not silently disarm the
    // guard for every save that follows.
    const { result } = renderHook(() => useContentVersionGuard(3));
    act(() => result.current.observe(undefined));
    expect(result.current.check()).toEqual({ expectedContentVersion: 3 });
  });

  it('recognises a version conflict', () => {
    const { result } = renderHook(() => useContentVersionGuard(1));
    let handled = false;
    act(() => {
      handled = result.current.handleError(conflict());
    });
    expect(handled).toBe(true);
    expect(result.current.hasConflict).toBe(true);
  });

  it('does not claim unrelated failures', () => {
    const { result } = renderHook(() => useContentVersionGuard(1));
    let handled = true;
    act(() => {
      handled = result.current.handleError(new Error('network down'));
    });
    expect(handled).toBe(false);
    expect(result.current.hasConflict).toBe(false);
  });

  it('refuses every save while a conflict is unresolved', () => {
    const { result } = renderHook(() => useContentVersionGuard(1));
    const error = conflict();
    act(() => { result.current.handleError(error); });

    expect(result.current.inConflict()).toBe(true);
    expect(() => result.current.check()).toThrow(error);
    // Not only the first one after it: autosave keeps trying.
    expect(() => result.current.check()).toThrow(error);
  });

  it('overwrites once when the user keeps their copy, then guards again', () => {
    const { result } = renderHook(() => useContentVersionGuard(1));
    act(() => { result.current.handleError(conflict()); });
    act(() => result.current.keepMine());

    expect(result.current.hasConflict).toBe(false);
    expect(result.current.check()).toEqual({ force: true });
    expect(result.current.check()).toEqual({ expectedContentVersion: 1 });
    act(() => result.current.saved(9));
    expect(result.current.check()).toEqual({ expectedContentVersion: 9 });
  });

  it('has nothing to keep without a conflict', () => {
    const { result } = renderHook(() => useContentVersionGuard(1));
    act(() => result.current.keepMine());
    expect(result.current.check()).toEqual({ expectedContentVersion: 1 });
  });

  it('is settled by a version the user saved themselves', () => {
    const { result } = renderHook(() => useContentVersionGuard(1));
    act(() => { result.current.handleError(conflict()); });
    act(() => result.current.saved(4));
    expect(result.current.hasConflict).toBe(false);
    expect(result.current.check()).toEqual({ expectedContentVersion: 4 });
  });

  it('dismisses a conflict without turning the next save into a force', () => {
    // The reload path: the user is discarding their copy, so the save that
    // follows must be guarded like any other.
    const { result } = renderHook(() => useContentVersionGuard(1));
    act(() => {
      result.current.handleError(conflict());
    });
    act(() => result.current.dismiss());

    expect(result.current.hasConflict).toBe(false);
    expect(result.current.check()).toEqual({ expectedContentVersion: 1 });
  });

  it('ignores an observation older than the one it holds', () => {
    // A metadata query that resolved before a save it knows nothing about.
    // Taking its word would re-arm the guard against a revision the server has
    // already moved past, and every save after it would be rejected.
    const { result } = renderHook(() => useContentVersionGuard(1));
    act(() => result.current.observe(3));
    act(() => result.current.observe(2));
    expect(result.current.check()).toEqual({ expectedContentVersion: 3 });
  });

  it('keeps `check` stable across renders so mutations are not rebuilt per keystroke', () => {
    const { result, rerender } = renderHook(() => useContentVersionGuard(1));
    const first = result.current.check;
    rerender();
    expect(result.current.check).toBe(first);
  });

  it('keeps the guard itself stable across renders', () => {
    // Editors put the guard in the dependency list of the effect that reports
    // the loaded version. A fresh object per render re-runs that effect on
    // every keystroke, undoing every version learned from a save since.
    const { result, rerender } = renderHook(() => useContentVersionGuard(1));
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});

describe('saving with other people in the file', () => {
  afterEach(() => { vi.useRealTimers(); });

  function live(hasPeers = true) {
    const hook = renderHook(() => useContentVersionGuard(5));
    const announce = vi.fn();
    hook.result.current.live.current = { hasPeers: () => hasPeers, announce };
    return { guard: () => hook.result.current, announce };
  }

  it('tells them which version it saved', async () => {
    const { guard, announce } = live();
    await act(async () => { await guard().write(async () => ({ contentVersion: 6 })); });
    expect(announce.mock.calls).toEqual([[5, 6]]);
  });

  it('saves again over a version one of them saved', async () => {
    vi.useFakeTimers();
    const { guard } = live();
    const attempt = vi.fn()
      .mockRejectedValueOnce(conflict())
      .mockResolvedValueOnce({ contentVersion: 7 });
    let saving!: Promise<unknown>;
    act(() => { saving = guard().write(attempt); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(attempt).toHaveBeenCalledTimes(1);

    act(() => guard().peerSaved(6, 5));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); await saving; });

    expect(attempt.mock.calls).toEqual([[{ expectedContentVersion: 5 }], [{ expectedContentVersion: 6 }]]);
    expect(guard().hasConflict).toBe(false);
  });

  it('notices when they said so before the server refused the save', async () => {
    const { guard } = live();
    const attempt = vi.fn()
      .mockImplementationOnce(async () => { guard().peerSaved(6, 5); throw conflict(); })
      .mockResolvedValueOnce({ contentVersion: 7 });
    await act(async () => { await guard().write(attempt); });
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('gives up when nobody says it was them', async () => {
    vi.useFakeTimers();
    const { guard } = live();
    const attempt = vi.fn().mockRejectedValue(conflict());
    let failed: unknown;
    act(() => { void guard().write(attempt).catch((e) => { failed = e; }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(PEER_SAVE_WAIT_MS + 100); });
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(guard().handleError(failed)).toBe(true);
  });

  it('does not wait when alone', async () => {
    const { guard } = live(false);
    const attempt = vi.fn().mockRejectedValue(conflict());
    await expect(guard().write(attempt)).rejects.toThrow('changed on the server');
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('does not take a save made over a version it never saw', () => {
    // 6 came from outside. Whoever saved 7 had seen it; this editor has not.
    const { guard } = live();
    act(() => guard().peerSaved(7, 6));
    expect(guard().check()).toEqual({ expectedContentVersion: 5 });
  });

  it('is settled by one of them keeping the copy they share', () => {
    const { guard } = live();
    act(() => { guard().handleError(conflict()); });
    act(() => guard().peerSaved(7, 5));
    expect(guard().hasConflict).toBe(false);
    expect(guard().check()).toEqual({ expectedContentVersion: 7 });
  });
});

describe('ApiClientError conflict detection', () => {
  it('matches on the code, not the status, so other 409s are not swallowed', async () => {
    const { isContentVersionConflict } = await import('@neutrino/api-core');
    expect(isContentVersionConflict(conflict())).toBe(true);
    expect(
      isContentVersionConflict(new ApiClientError(409, 'ALREADY_EXISTS', 'name taken')),
    ).toBe(false);
    expect(isContentVersionConflict(new Error('nope'))).toBe(false);
    expect(isContentVersionConflict(undefined)).toBe(false);
  });
});

describe('contentVersionQuery', () => {
  it('is empty when there is no guard, so unguarded saves are unchanged', async () => {
    const { contentVersionQuery } = await import('@neutrino/api-core');
    expect(contentVersionQuery(undefined)).toBe('');
    expect(contentVersionQuery({})).toBe('');
  });

  it('sends the expected version', async () => {
    const { contentVersionQuery } = await import('@neutrino/api-core');
    expect(contentVersionQuery({ expectedContentVersion: 5 })).toBe('?expectedContentVersion=5');
  });

  it('sends force on its own, without an expected version', async () => {
    const { contentVersionQuery } = await import('@neutrino/api-core');
    expect(contentVersionQuery({ force: true })).toBe('?force=true');
  });

  it('omits force when it is false rather than sending a no-op parameter', async () => {
    const { contentVersionQuery } = await import('@neutrino/api-core');
    expect(contentVersionQuery({ expectedContentVersion: 2, force: false })).toBe(
      '?expectedContentVersion=2',
    );
  });
});
