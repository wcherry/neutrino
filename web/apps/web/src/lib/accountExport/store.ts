/**
 * The export that is running. It lives outside React so that leaving Settings doesn't stop it; only
 * closing the tab does, and then it can be carried on.
 */

import { accountSource } from './source';
import { ExportStopped, runExport, type ExportProgress, type ExportResult } from './run';
import { FolderTarget, zipState, ZipTarget } from './target';

export type ExportState =
  | { phase: 'idle' }
  | { phase: 'running'; progress: ExportProgress; stopping: boolean }
  | { phase: 'stopped'; message: string; to: 'folder' | 'zip' }
  | { phase: 'done'; result: ExportResult; to: 'folder' | 'zip'; folder?: string };

let state: ExportState = { phase: 'idle' };
let stopper: AbortController | null = null;
const listeners = new Set<() => void>();

function set(next: ExportState): void {
  state = next;
  listeners.forEach((l) => l());
}

type FolderPicker = (options: { id: string; mode: 'readwrite'; startIn: string }) => Promise<FileSystemDirectoryHandle>;
const folderPicker = () => (globalThis as { showDirectoryPicker?: FolderPicker }).showDirectoryPicker;

/** Chrome and Edge can save into a folder. Safari and Firefox get ZIP files. */
export const canPickFolder = () => typeof folderPicker() === 'function';

function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  // Long enough for a person to answer the browser's "where to?".
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60_000);
}

const askBeforeLeaving = (event: BeforeUnloadEvent) => event.preventDefault();

function localDay(): string {
  const d = new Date();
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}

export const accountExport = {
  get: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },

  /** Whether an earlier export to ZIP files was left unfinished. A folder's own file says it of a folder. */
  async hasUnfinishedZip(userId: string): Promise<boolean> {
    return (await zipState.load(userId).catch(() => null)) !== null;
  },
  forgetUnfinishedZip: (userId: string) => zipState.clear(userId),

  /** Has to be called from a click: the browser won't show its folder picker otherwise. */
  async start(userId: string, to: 'folder' | 'zip'): Promise<void> {
    if (state.phase === 'running') return;
    const today = localDay();
    let chosen: FileSystemDirectoryHandle | null = null;
    if (to === 'folder') {
      try {
        chosen = await folderPicker()!({ id: 'neutrino-export', mode: 'readwrite', startIn: 'documents' });
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        throw err;
      }
    }
    const abort = new AbortController();
    stopper = abort;
    set({ phase: 'running', stopping: false, progress: { total: null, done: 0, current: null, waiting: false, failures: 0 } });
    window.addEventListener('beforeunload', askBeforeLeaving);
    try {
      const target = chosen ? await FolderTarget.open(chosen, userId, today) : await ZipTarget.open(userId, today, saveBlob);
      const result = await runExport({
        source: accountSource(userId), target, userId, today, signal: abort.signal,
        onProgress: (progress) => set({ phase: 'running', stopping: abort.signal.aborted, progress }),
      });
      set({ phase: 'done', result, to, folder: target instanceof FolderTarget ? target.name : undefined });
    } catch (err) {
      const known = err instanceof ExportStopped;
      if (!known) console.error('[export] failed', err);
      set({ phase: 'stopped', to, message: known ? err.message : `The export stopped: ${err instanceof Error ? err.message : 'something went wrong'}` });
    } finally {
      window.removeEventListener('beforeunload', askBeforeLeaving);
      stopper = null;
    }
  },

  stop(): void {
    stopper?.abort();
    if (state.phase === 'running') set({ ...state, stopping: true });
  },

  dismiss(): void {
    if (state.phase !== 'running') set({ phase: 'idle' });
  },
};
