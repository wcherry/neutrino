/**
 * Drawings are E2EE like everything else (issue #95).
 *
 * They were the one exception. `drawingApi.autosaveContent` wrote the body to
 * Drive as `application/json` — readable text, no key ref, no route back — so
 * every drawing ever saved sat in storage in the clear while the note, doc,
 * sheet, slide and diagram beside it were ciphertext. Nobody had decided that;
 * the app simply never grew an encrypted write, and the plaintext one worked.
 *
 * What is covered here is the whole round trip, because a half-migration is
 * worse than none: encrypting the save without decrypting the load turns every
 * existing drawing into an empty canvas, and the "existing drawing" case is
 * what `isNewEncryption` exists to keep working.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor, act, fireEvent } from '@testing-library/react';
import React from 'react';

import { createDocument, createRect } from '../../app/(apps)/drawing/editor/document/factory';
import { addObjects, setTitle } from '../../app/(apps)/drawing/editor/document/edits';
import { flattenTree } from '../../app/(apps)/drawing/editor/document/tree';

const DRAWING_ID = 'draw-1';
const DEK = new Uint8Array(32).fill(5);

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({ get: (k: string) => (k === 'id' ? DRAWING_ID : null) }),
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
}));

const autosaveEncryptedContent = vi.fn();
const getDrawing = vi.fn();

vi.mock('@neutrino/api-drawing', () => ({
  drawingApi: {
    getDrawing: (...a: unknown[]) => getDrawing(...a),
    autosaveEncryptedContent: (...a: unknown[]) => autosaveEncryptedContent(...a),
  },
  extractDrawingText: () => '',
}));

/** The plaintext read path, for a drawing saved before this change. */
const readContentAsText = vi.fn();
vi.mock('@neutrino/api-core', () => ({
  request: (...a: unknown[]) => readContentAsText(...a),
}));

/**
 * The read path is `driveReadBytes`, not `storageApi.downloadFile`.
 *
 * The difference is the whole of the "opens a drawing that has no body yet"
 * case below: a drawing is created with no blob, and the download endpoint
 * answers that with 409 `NO_CONTENT` rather than with zero bytes.
 * `driveReadBytes` is where that is turned back into an empty body.
 */
const readBytes = vi.fn();
vi.mock('@neutrino/api-drive', () => ({
  driveReadBytes: (...a: unknown[]) => readBytes(...a),
  isMissingEncryptionKey: (err: unknown) => err instanceof Error && err.message === 'no-dek',
}));

vi.mock('@neutrino/e2e-crypto', () => ({
  // Ciphertext here is the plaintext with a marker prefix, so a test can tell
  // "decrypted correctly" from "read the raw bytes and got lucky". Bytes
  // without the marker throw, as real decryption does on anything that is not
  // ciphertext — which is how the editor recognises a body still in the clear.
  decryptFile: (bytes: Uint8Array) => {
    const marker = [0xc1, 0xc2, 0xc3, 0xc4];
    if (marker.some((b, i) => bytes[i] !== b)) throw new Error('not ciphertext');
    return bytes.slice(4);
  },
}));

let dekNow: Uint8Array | null = DEK;
let isNewEncryption = false;
let dekResolved = true;
vi.mock('@/hooks/useEncryptedDocumentContent', () => ({
  useEncryptedDocumentContent: () => ({
    dekRef: { get current() { return dekNow; } },
    dekResolved,
    isNewEncryption,
    awaitDek: () => Promise.resolve(dekNow),
    autosave: vi.fn(),
    createVersion: vi.fn(),
    isAutosaving: false,
    isCreatingVersion: false,
    autosaveError: null,
    createVersionError: null,
  }),
}));

const toastWarning = vi.fn();
vi.mock('@neutrino/ui', async (importOriginal) => ({
  // The real panels and rails; only the pieces these tests stand in for are replaced.
  ...(await importOriginal<typeof import('@neutrino/ui')>()),
  Spinner: () => <div data-testid="spinner" />,
  useToast: () => ({
    success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: toastWarning,
  }),
}));

vi.mock('@neutrino/auth', () => ({ useUser: () => ({ id: 'user-1' }) }));
vi.mock('@/lib/searchIndexUpdate', () => ({ indexOnSave: vi.fn() }));
vi.mock('@/hooks/useContentVersionGuard', () => ({
  useContentVersionGuard: () => ({
    observe: vi.fn(), saved: vi.fn(), check: () => undefined, handleError: () => false,
    inConflict: () => false, write: (attempt: (check: undefined) => unknown) => attempt(undefined),
  }),
}));

vi.mock('next/dynamic', () => ({ default: () => () => null }));

/** Captures the canvas' onDocumentChange so a test can make the editor dirty. */
let onDocumentChange: (doc: unknown) => void = () => {};
vi.mock('../../app/(apps)/drawing/editor/DrawingCanvas', () => ({
  DrawingCanvas: (props: { onDocumentChange?: (doc: unknown) => void; doc?: unknown }) => {
    if (props.onDocumentChange) onDocumentChange = props.onDocumentChange;
    return <div data-testid="canvas" />;
  },
}));
vi.mock('../../app/(apps)/drawing/editor/DrawingToolbar', () => ({ DrawingToolbar: () => null }));
vi.mock('../../app/(apps)/drawing/editor/DrawingMenuBar', () => ({ DrawingMenuBar: () => null }));
vi.mock('../../app/(apps)/drawing/editor/StatusBar', () => ({ StatusBar: () => null }));
vi.mock('../../app/(apps)/drawing/editor/StylePanel', () => ({ StylePanel: () => null }));
vi.mock('../../app/(apps)/drawing/editor/LayersPanel', () => ({ LayersPanel: () => null }));
vi.mock('../../app/(apps)/drawing/editor/ExportDialog', () => ({ ExportDialog: () => null }));
vi.mock('../../app/(apps)/drawing/editor/page.module.css', () => ({
  default: new Proxy({}, { get: (_t, k) => String(k) }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A stored drawing: one vector layer holding one rectangle.
 *
 * Built through the real factory rather than written out by hand, so a change
 * to the document model cannot leave this file asserting a round trip through a
 * shape the editor no longer reads.
 */
const STORED_DOC = (() => {
  const base = createDocument({ title: 'Sketch' });
  const layer = flattenTree(base.root).find((f) => f.node.type === 'vector')!.node;
  return addObjects(base, layer.id, [createRect({ x: 4, y: 4, width: 40, height: 20 })]);
})();

const BODY = JSON.stringify(STORED_DOC);

/** The stored form of `BODY` once encrypted: a 4-byte marker, then the text. */
function asCiphertext(text: string): Uint8Array {
  const plain = new TextEncoder().encode(text);
  const out = new Uint8Array(plain.length + 4);
  out.set([0xc1, 0xc2, 0xc3, 0xc4], 0);
  out.set(plain, 4);
  return out;
}

async function renderEditor() {
  const { DrawingEditor } = await import('../../app/(apps)/drawing/editor/DrawingEditor');
  return render(<DrawingEditor />);
}

/**
 * Render and wait until the canvas is on screen.
 *
 * The editor shows a spinner while loading, so the canvas — and with it the
 * `onDocumentChange` handle these tests drive — does not exist until the load
 * settles. Waiting on `getDrawing` alone is not enough: it resolves the moment
 * the request goes out, leaving `onDocumentChange` pointing at the previous
 * test's unmounted editor, where setting state is a silent no-op.
 */
async function renderLoadedEditor() {
  const utils = await renderEditor();
  await utils.findByTestId('canvas');
  return utils;
}

beforeEach(() => {
  vi.clearAllMocks();
  dekNow = DEK;
  isNewEncryption = false;
  dekResolved = true;
  getDrawing.mockResolvedValue({
    id: DRAWING_ID,
    title: 'Sketch',
    contentUrl: `/api/v1/drive/files/${DRAWING_ID}`,
    contentVersion: 1,
  });
  readBytes.mockResolvedValue(asCiphertext(BODY));
  readContentAsText.mockResolvedValue(BODY);
  autosaveEncryptedContent.mockResolvedValue({ contentVersion: 2 });
});

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

describe('loading a drawing', () => {
  it('downloads and decrypts a drawing that has a key', async () => {
    await renderEditor();

    await waitFor(() => expect(readBytes).toHaveBeenCalledWith(DRAWING_ID));
    // `responseType: 'text'` on ciphertext is a UTF-8 decode of random bytes —
    // mojibake, and a silently empty canvas. The blob path is the only correct
    // one for an encrypted body.
    expect(readContentAsText).not.toHaveBeenCalled();
  });

  /**
   * A drawing saved before this change is still plaintext, and
   * `useEncryptedDocumentContent` hands out a freshly minted DEK for it — so
   * "has a DEK" cannot be the test for "is encrypted", and getting it wrong
   * empties the user's canvas on open.
   *
   * What tells them apart is the body: the download is the same request either
   * way, and bytes that will not decrypt but do read as a drawing are one still
   * in the clear. That replaces `isNewEncryption`, which only knows about the
   * session that minted the key — not about a drawing created in an earlier one
   * and never written since.
   */
  it('reads a pre-existing plaintext drawing as text', async () => {
    readBytes.mockResolvedValue(new TextEncoder().encode(BODY));

    await renderEditor();

    await waitFor(() => expect(autosaveEncryptedContent).toHaveBeenCalled());
    // Read as a drawing, then sealed: the body goes back encrypted, unchanged.
    const [id, content, filename, dek] = autosaveEncryptedContent.mock.calls[0];
    expect(id).toBe(DRAWING_ID);
    expect(filename).toBe('drawing.json');
    expect(dek).toBe(DEK);
    expect(JSON.parse(content as string)).toEqual(JSON.parse(BODY));
  });

  /**
   * A newly created drawing has **no body at all**: the server writes no seed,
   * because a constant one would give every drawing in the system the same
   * layer UUIDs and would sit in storage in the clear until the first save.
   *
   * `driveReadBytes` reports that as zero bytes (the download endpoint answers
   * a row with no blob with 409 `NO_CONTENT`), and the editor has to read it as
   * "new document, write the first body" rather than as a failure. Reading it
   * as a failure is what left every newly created drawing on "Failed to load
   * drawing" — every drawing e2e spec failed on it, none of them about loading.
   */
  it('opens a drawing that has no stored body yet, and writes one', async () => {
    readBytes.mockResolvedValue(new Uint8Array(0));

    const { findByTestId, queryByText } = await renderEditor();

    // It opens rather than erroring.
    await findByTestId('canvas');
    expect(queryByText('Failed to load drawing')).toBeNull();

    // …and seeds itself, so the file does not stay empty until someone
    // happens to draw on it.
    await waitFor(() => expect(autosaveEncryptedContent).toHaveBeenCalled(), { timeout: 5_000 });
    const [, content] = autosaveEncryptedContent.mock.calls[0];
    expect(JSON.parse(content as string)).toMatchObject({ version: 2 });
  });

  it('leaves a body it cannot decrypt alone', async () => {
    // Neither decryptable nor a drawing: ciphertext this key cannot open, whose
    // content sealing would destroy.
    readBytes.mockResolvedValue(new Uint8Array([0x8f, 0x1d, 0xff, 0x02, 0xc3, 0x28]));

    const { findByText } = await renderEditor();

    // Refused, not opened: opening a blank canvas here would let the first
    // autosave replace a drawing whose key is merely unavailable.
    await findByText(/could not be decrypted/i);
    await new Promise((r) => setTimeout(r, 200));
    expect(autosaveEncryptedContent).not.toHaveBeenCalled();
  });

  /**
   * A reload mounts the editor before the keyring is unlocked. A blank canvas opened then could be
   * saved over the real drawing as soon as the key arrived.
   */
  it('opens nothing while locked, and the drawing once unlocked', async () => {
    const { DrawingEditor } = await import('../../app/(apps)/drawing/editor/DrawingEditor');
    dekNow = null;
    const { rerender, findByText, findByTestId, queryByTestId } = render(<DrawingEditor />);
    await findByText(/unlock your encryption key/i);
    expect(queryByTestId('canvas')).toBeNull();

    dekResolved = false;
    rerender(<DrawingEditor />);
    dekNow = DEK;
    dekResolved = true;
    rerender(<DrawingEditor />);
    await findByTestId('canvas');
    expect(readBytes).toHaveBeenCalledWith(DRAWING_ID);
    await new Promise((r) => setTimeout(r, 1200));
    expect(autosaveEncryptedContent).not.toHaveBeenCalled();
  });

  it('keeps a rename when the key is resolved again', async () => {
    const { DrawingEditor } = await import('../../app/(apps)/drawing/editor/DrawingEditor');
    const { rerender, findByLabelText, getByLabelText } = render(<DrawingEditor />);
    const title = await findByLabelText('Drawing title');
    fireEvent.change(title, { target: { value: 'Renamed' } });

    dekResolved = false;
    rerender(<DrawingEditor />);
    dekResolved = true;
    rerender(<DrawingEditor />);
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });

    expect(getByLabelText('Drawing title')).toHaveProperty('value', 'Renamed');
    expect(getDrawing).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

describe('saving a drawing', () => {
  it('writes the body encrypted', async () => {
    await renderLoadedEditor();

    await act(async () => {
      onDocumentChange(setTitle(STORED_DOC, 'Edited'));
      // Past the 1 s autosave debounce.
      await new Promise((r) => setTimeout(r, 1200));
    });

    await waitFor(() => expect(autosaveEncryptedContent).toHaveBeenCalled(), { timeout: 5_000 });
    const [id, content, filename, dek] = autosaveEncryptedContent.mock.calls[0];
    expect(id).toBe(DRAWING_ID);
    expect(filename).toBe('drawing.json');
    expect(dek).toBe(DEK);
    expect(JSON.parse(content as string)).toMatchObject({ version: 2 });
  });

  /**
   * The autosave endpoint applies a rename carried in its `metadata` part, so a
   * save that sends a title renames the file. A body-only save must send none.
   *
   * Without this the first save of a newly created drawing — which is written
   * as soon as it opens, since the server writes no seed — carries the name the
   * file had at load and undoes any rename made in between. That is what
   * reverted a freshly renamed drawing to "Untitled drawing" a second later,
   * with the PATCH that renamed it already returned 200.
   */
  it('does not send a title with a save that only writes the body', async () => {
    await renderLoadedEditor();

    await act(async () => {
      onDocumentChange(setTitle(STORED_DOC, 'Edited'));
      await new Promise((r) => setTimeout(r, 1200));
    });

    await waitFor(() => expect(autosaveEncryptedContent).toHaveBeenCalled(), { timeout: 5_000 });
    const [, , , , metadata] = autosaveEncryptedContent.mock.calls[0];
    expect(metadata).toBeUndefined();
  });

  it('writes nothing when the vault is locked', async () => {
    await renderLoadedEditor();
    dekNow = null;

    await act(async () => {
      onDocumentChange(setTitle(STORED_DOC, 'Edited'));
      await new Promise((r) => setTimeout(r, 1200));
    });

    expect(autosaveEncryptedContent).not.toHaveBeenCalled();
    await waitFor(() => expect(toastWarning).toHaveBeenCalled(), { timeout: 5_000 });
  });
});
