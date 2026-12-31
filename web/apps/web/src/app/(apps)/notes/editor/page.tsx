'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEditorExit } from '@/lib/editorReturn';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { Spinner, useToast } from '@neutrino/ui';
import {
  filesystemApi,
  storageApi,
  driveReadContent,
  driveAutosaveEncryptedContent,
  encryptionApi,
  mintFileKey,
  canEncryptFor,
  isMissingEncryptionKey,
} from '@neutrino/api-drive';
import { linksApi } from '@neutrino/api-links';
import { createNote, extractNoteText, listAllNotes } from '@/lib/noteFiles';
import { initSodium, decryptFile, fromBase64url, isUnlocked } from '@neutrino/e2e-crypto';
import { ENCRYPTION_WARNING_MESSAGE } from '@/components/EncryptionWarningMessage';
import { useUser } from '@neutrino/auth';
import { useEncryptedDocumentContent } from '@/hooks/useEncryptedDocumentContent';
import { indexOnSave } from '@/lib/searchIndexUpdate';
import { looksLikeJsonBody } from '@/lib/storedBody';
import { isUnreachable, type FileInfo } from '@/lib/api';
import { type FileSource, discardUnsent, holdOpen, openSource, readFileInfo, saveFile, SavedOnDevice, serverSource } from '@/lib/offlineFiles';
import { useKeptOffline } from '@/hooks/useKeptOffline';
import { useContentVersionGuard } from '@/hooks/useContentVersionGuard';
import { VersionConflictDialog } from '@/components/VersionConflictDialog';
import { useFileSync } from '@/hooks/useFileSync';
import BlockEditor, { Block, type BlockEditorHandle, serializeBlocks, parseNote, serializeNote } from './BlockEditor';
import { extractWikiLinkTitles, blocksToHtml, type NoteLinkTarget } from './blockEditorHelpers';
import dynamic from 'next/dynamic';
import { Plus } from 'lucide-react';
import { splitFrontMatter, type FrontMatter } from '@/lib/noteFrontMatterBlock';
import { syncFrontMatterTags, sameTags } from '@/lib/noteTagSync';
import propertyStyles from './NoteProperties.module.css';
import { HamburgerMenu } from './MenuBar';
import { copyNoteLink } from '../copyNoteLink';
import { useCommands } from '@neutrino/commands';
import styles from './page.module.css';
import { useDocumentPreview } from '@/hooks/useDocumentPreview';
import { renderElementPreview } from '@/lib/documentPreview';
import { useFileTitle } from '@/lib/pageTitle';

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error' | 'device';

const AUTOSAVE_DELAY_MS = 2000;
/** How long after a save that failed it is tried again. */
const SAVE_AGAIN_MS = 15000;
/** Fallback poll used only while the live-update socket is down. */
const OFFLINE_POLL_MS = 15000;

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Whether these bytes could be a note's body rather than its ciphertext.
 *
 * A note body is `JSON.stringify(Block[])` or, for the oldest notes, plain
 * text — either way ordinary printable characters. Ciphertext decoded as UTF-8
 * is full of control bytes and replacement characters, so this separates the
 * two well enough to decide whether showing the bytes would be help or
 * gibberish. Tabs and newlines are legitimate note text; the rest of the C0
 * range is not.
 */
function looksLikeNoteText(raw: string): boolean {
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/.test(raw);
}

/**
 * Reading front matter takes a YAML parser, and most notes have none: the parser
 * and the Properties panel load only for a note that has front matter, or when
 * the user adds properties (issue #257). This route has a bundle budget.
 */
type FrontMatterLib = typeof import('@/lib/noteFrontMatter');
let loadedFrontMatterLib: FrontMatterLib | null = null;
function loadFrontMatterLib(): Promise<FrontMatterLib> {
  return import('@/lib/noteFrontMatter').then(lib => (loadedFrontMatterLib = lib));
}
const NoteProperties = dynamic(() => import('./NoteProperties').then(m => m.NoteProperties), { ssr: false });
const NO_FRONT_MATTER = { title: null, tags: [] as string[], aliases: [] as string[] };

/**
 * The note's front-matter `title:` as text, when it has that key — even empty, so
 * clearing the field does not fall back to editing the file name mid-keystroke.
 */
function frontMatterTitleKey(lib: FrontMatterLib, fm: FrontMatter): string | null {
  const p = lib.readProperties(fm.yaml).find(prop => prop.key === 'title');
  return p && p.kind === 'text' ? String(p.value ?? '') : null;
}

function printNote(title: string, blocks: Block[]) {
  const pw = window.open('', '_blank');
  if (!pw) return;
  pw.document.write(`<!DOCTYPE html><html><head>
<meta charset="UTF-8"><title>${title || 'Untitled note'}</title>
<style>
* { box-sizing: border-box; }
body { margin: 40px auto; max-width: 700px; font-family: Arial, sans-serif; font-size: 11pt; color: #000; }
h1 { font-size: 20pt; margin: 0 0 16pt; }
p, li { line-height: 1.5; margin: 0 0 8pt; }
blockquote { border-left: 3px solid #ccc; margin: 0 0 8pt; padding-left: 12pt; color: #555; }
pre { background: #f5f5f5; padding: 8pt; border-radius: 4px; overflow-x: auto; white-space: pre-wrap; }
table { border-collapse: collapse; margin-bottom: 8pt; }
td { border: 1px solid #ccc; padding: 4pt 8pt; }
</style></head><body>
<h1>${title || 'Untitled note'}</h1>
${blocksToHtml(blocks)}
</body></html>`);
  pw.document.close();
  pw.focus();
  pw.print();
}

/**
 * One editor mount per note — see `(apps)/editorSession.tsx` for why opening a
 * second note would otherwise re-render this component with the previous note's
 * blocks, title and version guard still in hand (issue #214).
 */
export default function NoteEditorPage() {
  const id = useSearchParams().get('id') ?? '';
  return <NoteEditor key={id} noteId={id} />;
}

/** How much of a note Drive's preview shows: a portrait card the editor's width. */
const PREVIEW_ASPECT = 1.3;
/** About as many lines of Markdown as that card holds; edits below them redraw nothing. */
const PREVIEW_LINES = 40;

function notePreviewSignature(markdown: string): string {
  return markdown.split('\n', PREVIEW_LINES).join('\n');
}

function NoteEditor({ noteId }: { noteId: string }) {
  const router = useRouter();
  const exitEditor = useEditorExit();
  const queryClient = useQueryClient();
  // Drive's picture of this note: the top of the editor, as it is drawn here.
  const editorAreaRef = useRef<HTMLDivElement | null>(null);
  const preview = useDocumentPreview(noteId, {
    render: async () => {
      const area = editorAreaRef.current;
      if (!area?.clientWidth) return null;
      return renderElementPreview(area, {
        width: area.clientWidth,
        height: Math.round(area.clientWidth * PREVIEW_ASPECT),
      });
    },
  });
  const currentUser = useUser();
  const toast = useToast();
  // Rejects a save that would overwrite a revision written elsewhere since this
  // note was loaded. See `useContentVersionGuard`.
  const versionGuard = useContentVersionGuard();

  const [blocks, setBlocks] = useState<Block[]>([]);
  const [title, setTitle] = useState('');
  /**
   * The note's front matter (issue #257), held beside its blocks and shown as
   * Properties. Kept as the block's own text so a save writes back exactly what
   * was read unless a property was edited.
   */
  const [frontMatter, setFrontMatter] = useState<FrontMatter | null>(null);
  const frontMatterRef = useRef<FrontMatter | null>(null);
  const frontMatterTouchedRef = useRef(false);
  /**
   * The front-matter tags last put on the note's Drive file, so a tag taken out
   * of the front matter is taken off the file and a Drive tag added by hand is
   * left alone. Seeded from the tags the note opened with; the first save syncs
   * whatever the note says, in case it was written somewhere that does not sync.
   */
  const syncedTagsRef = useRef<string[]>([]);
  const tagSyncPendingRef = useRef(true);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  // What the note is called on screen: its front-matter `title:` when it has one,
  // else its file name (issue #257).
  const [fmLib, setFmLib] = useState<FrontMatterLib | null>(loadedFrontMatterLib);
  /** Add properties was pressed: the panel opens on its add row. */
  const [startAdding, setStartAdding] = useState(false);
  const frontMatterTitle = frontMatter && fmLib ? frontMatterTitleKey(fmLib, frontMatter) : null;
  const displayTitle = frontMatterTitle ?? title;
  useFileTitle(displayTitle);
  const [showBacklinks, setShowBacklinks] = useState(true);

  const titleInputRef = useRef<HTMLInputElement>(null);
  const blockEditorRef = useRef<BlockEditorHandle>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveSoonRef = useRef<(delay?: number) => void>(() => {});
  const lastSavedRef = useRef({ content: '', title: '' });
  /** Editor holds edits that have not reached the server yet. */
  const dirtyRef = useRef(false);
  /**
   * Bumped on every local edit. A save only clears `dirtyRef` if no further
   * edit arrived while it was in flight — otherwise those newer keystrokes
   * would be exposed to being overwritten by an incoming remote revision.
   */
  const editSeqRef = useRef(0);
  /** A save is in flight. */
  const savingRef = useRef(false);
  /** The editor has been seeded with server content for this note. */
  const seededRef = useRef(false);
  /**
   * The title and blocks as they stand right now, for the debounced save.
   *
   * The save used to be handed the values captured by the render that
   * scheduled it, and every schedule cancels the one before it — so a keystroke
   * in the body that landed before the title's re-render replaced the pending
   * save with one carrying the *old* name. That save then found the title
   * unchanged, sent no rename, and recorded the stale name as the last saved
   * one, so no later save sent it either: the note kept the name the user had
   * typed over, and only in the tab they typed it in.
   */
  const titleRef = useRef('');
  const blocksRef = useRef<Block[]>([]);
  /**
   * Which of the two the user has edited, tracked separately so the first seed
   * can leave those alone and still fill in the other. Renaming a note the
   * moment it opens touches the title and not the body, and a seed skipped
   * wholesale for that leaves the body with no blocks at all — no placeholder,
   * nothing to type into.
   */
  const titleTouchedRef = useRef(false);
  const blocksTouchedRef = useRef(false);
  // Set when the content read finds the server holding this note in the clear.
  // A ref, not state: setting state from inside a query function re-renders
  // mid-fetch and sets a second fetch going. `contentUpdatedAt` below is the
  // reactive signal instead — it moves on every completed read, including one
  // that returns the same text as the last.
  const serverPlaintextRef = useRef(false);
  const sealDoneRef = useRef(false);
  /** `updatedAt` of the revision currently in the editor. */
  const appliedUpdatedAtRef = useRef<string | null>(null);

  const { dekResolved, isNewEncryption, awaitDek } = useEncryptedDocumentContent({
    id: noteId,
    filename: 'note.md',
  });
  const keptOffline = useKeptOffline(noteId, awaitDek);

  // ── Live updates ──────────────────────────────────────────────────────────
  // Peers signal "this note changed"; the content itself is re-read (and
  // decrypted) locally, so E2EE notes never travel through the relay.
  const onRemoteUpdateRef = useRef<(() => void) | null>(null);
  onRemoteUpdateRef.current = () => {
    queryClient.invalidateQueries({ queryKey: ['note', noteId] });
    queryClient.invalidateQueries({ queryKey: ['note-content', noteId] });
  };

  const { connected, broadcastFileUpdate } = useFileSync({
    fileId: noteId,
    enabled: !!noteId,
    onRemoteUpdateRef,
  });

  const { data: note, isLoading: metaLoading } = useQuery({
    queryKey: ['note', noteId],
    queryFn: () => readFileInfo(noteId),
    // Asked even when the browser says it is offline: the note may be kept here.
    networkMode: 'always',
    enabled: !!noteId,
    // Metadata is the change detector for remote edits: always refetch on
    // focus, and poll as a fallback whenever the socket is unavailable.
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: connected ? false : OFFLINE_POLL_MS,
  });

  /**
   * The last content read, and the file version it holds at least: the one known before the read
   * began. Kept together because the details refresh on their own (on focus, on a peer's signal),
   * and the version guard must only learn of a version whose text is in the editor (issue #413).
   */
  const readRef = useRef<{ text: string; version: number | undefined } | null>(null);
  const noteRef = useRef(note);
  noteRef.current = note;
  const readAsVersion = async (read: (source: FileSource, info: FileInfo) => Promise<string>): Promise<string> => {
    // Opened from the edits on this device, when it holds any; read again from the server.
    const source = seededRef.current ? serverSource(noteId, currentUser?.id) : await openSource(noteId, currentUser?.id);
    const info = source.unsent ? await source.info() : noteRef.current!;
    const text = await read(source, info);
    readRef.current = { text, version: info.contentVersion };
    if (!seededRef.current) unsentRef.current = source.unsent;
    return text;
  };
  /** The note was opened with edits the server has yet to be given. */
  const unsentRef = useRef<FileSource['unsent']>(null);
  useEffect(() => (noteId ? holdOpen(noteId) : undefined), [noteId]);

  // Content is fetched directly from the drive API, the same pattern
  // docs/sheets/slides use, rather than embedded in a notes-specific response.
  const {
    data: noteContent,
    isLoading: contentLoading,
    dataUpdatedAt: contentUpdatedAt,
  } = useQuery({
    queryKey: ['note-content', noteId, dekResolved],
    networkMode: 'always',
    queryFn: () => readAsVersion(async (source, info) => {
      // `awaitDek`, not `dekRef.current` — the same reason the save path below
      // uses it. The ref is empty while the key is still being fetched, and on
      // a reload this query is gated on `dekResolved`, which only means the
      // *attempt* has finished. Sampling the ref there reported "no key" for a
      // perfectly readable note and dropped through to the raw read below,
      // which for an encrypted note hands back its ciphertext — rendered as
      // the note's text, and then saved back over the real content by the next
      // autosave.
      const dek = await awaitDek();
      if (dek && !isNewEncryption) {
        await initSodium();
        // `driveReadBytes` underneath, not `downloadFile`: a note created a moment ago has
        // no body at all, and the download endpoint answers that with 409
        // `NO_CONTENT` — which `downloadFile` throws. Nothing catches it, and a
        // 4xx is not retried, so the read stayed in error for the life of the
        // page: `noteContent` never arrived, the editor seeded no blocks, and
        // the note rendered as an empty pane with nothing to type into.
        //
        // Reaching this branch for a note that has no body is a race rather
        // than a contradiction. `isNewEncryption` says "this session minted the
        // key, so what is stored is not sealed yet" — but it is read off the
        // render that built this closure, and for a note whose key is minted
        // while the read is being set up it is still `false` when `awaitDek`
        // hands back a key a moment later. The plaintext path below already
        // reads through `driveReadContent`, which swallows the same 409; this
        // is the encrypted path catching up with it.
        const stored = source.unsent ? source.unsent.bytes : await source.bytes(info);
        if (stored.byteLength === 0) return '';
        // Saves write raw ciphertext bytes. A note saved by the old
        // notes-CRUD API before it was fixed wrote the base64url *text* of
        // the ciphertext instead — decode that first, and fall back to the
        // raw bytes for everything saved since.
        try {
          return new TextDecoder().decode(
            decryptFile(fromBase64url(new TextDecoder().decode(stored)), dek),
          );
        } catch {
          try {
            return new TextDecoder().decode(decryptFile(stored, dek));
          } catch {
            // Neither encoding opened with this key, and two very different
            // situations land here. One: a note whose body predates encryption
            // — opening it minted a key ref, but nothing has rewritten the
            // content, so `isNewEncryption` is false on every later visit while
            // the stored bytes are still plain text. Two: real ciphertext this
            // key cannot open. Only the first is safe to show, so the bytes
            // have to actually look like note text.
            const raw = new TextDecoder().decode(stored);
            if (!looksLikeNoteText(raw)) {
              throw new Error('stored note content could not be decrypted');
            }
            // A key ref and a plaintext body: the note predates encryption, or
            // was created and left before anything encrypted it. The effect
            // below writes it back sealed — nothing else would.
            //
            // Sealing is a write, so it asks for stronger evidence than showing
            // the bytes does: `looksLikeNoteText` passes anything without
            // control characters, and sealing on that would overwrite real
            // ciphertext that happened to decode. A note body is JSON.
            if (looksLikeJsonBody(raw)) serverPlaintextRef.current = true;
            return raw;
          }
        }
      }
      // No DEK in hand. Raw bytes are only this note's text if it was never
      // encrypted — and a locked session cannot tell the difference, because
      // the key resolution that would have said so never ran.
      //
      // This is reachable on an ordinary reload: the keyring is unwrapped from
      // IndexedDB asynchronously, `useEncryptedDocumentContent` reports
      // `dekResolved` immediately while the session is still locked, and this
      // query is enabled off that. Reading raw there handed back the note's
      // ciphertext, which was rendered as its text — and would then be written
      // back over the real content by the next autosave. Failing instead is
      // recoverable: unlocking re-resolves the key, which flips `dekResolved`
      // and refetches this query with a DEK.
      if (currentUser?.id && !isUnlocked(currentUser.id)) {
        // A locked session has not minted anything, so a key ref on the server
        // means this note really was encrypted and these bytes really are its
        // ciphertext. (Once unlocked the check is useless: resolution mints a
        // key ref for a legacy note the moment it is opened, so every note has
        // one from then on — which is why this is asked only while locked.)
        const keyRef = await encryptionApi.getFileKey(noteId);
        if (keyRef) {
          throw new Error('note content is unreadable until the vault is unlocked');
        }
      }
      // Never encrypted — a legacy note stored as plaintext, or one whose key
      // was minted a moment ago (`isNewEncryption`), which means the same thing
      // for the body. With a key in hand that is a note to seal; without one
      // the session is locked and there is nothing to seal it with.
      const plain = await driveReadContent(`/api/v1/drive/files/${noteId}`);
      serverPlaintextRef.current = !!dek && looksLikeJsonBody(plain);
      return plain;
    }),
    enabled: !!note && dekResolved,
  });

  const isLoading = metaLoading || contentLoading;

  const { data: allNotesData } = useQuery({
    queryKey: ['notes'],
    queryFn: () => listAllNotes(),
  });

  const { data: backlinksData } = useQuery({
    queryKey: ['note-backlinks', noteId],
    queryFn: () => linksApi.getBacklinks(noteId),
    enabled: !!noteId,
  });

  // Other notes' front-matter aliases (issue #257), so [[Alias]] resolves and is
  // suggested like a title. An alias that is also some note's title is left out:
  // the title is what the link means.
  const { data: aliasData } = useQuery({
    queryKey: ['note-aliases'],
    queryFn: () => linksApi.listAliases(),
  });
  const allNotes: NoteLinkTarget[] = React.useMemo(() => {
    const notes = allNotesData ?? [];
    const titles = new Set(notes.map(n => n.title.toLowerCase()));
    const aliases = (aliasData?.aliases ?? [])
      .filter(a => !titles.has(a.alias.toLowerCase()))
      .map(a => ({ id: a.fileId, title: a.alias }));
    return [...notes, ...aliases];
  }, [allNotesData, aliasData]);
  const backlinks = backlinksData?.backlinks ?? [];

  // Switching notes starts from a clean slate.
  useEffect(() => {
    seededRef.current = false;
    titleTouchedRef.current = false;
    blocksTouchedRef.current = false;
    frontMatterTouchedRef.current = false;
    tagSyncPendingRef.current = true;
    dirtyRef.current = false;
    savingRef.current = false;
    appliedUpdatedAtRef.current = null;
    sealDoneRef.current = false;
    serverPlaintextRef.current = false;
  }, [noteId]);

  // A newer `updatedAt` than the revision on screen means someone else saved —
  // pull the content down. Our own saves record their `updatedAt` below, so
  // they never trigger a re-read.
  useEffect(() => {
    if (!note || !seededRef.current) return;
    if (appliedUpdatedAtRef.current && note.updatedAt !== appliedUpdatedAtRef.current) {
      queryClient.invalidateQueries({ queryKey: ['note-content', noteId] });
    }
  }, [note, noteId, queryClient]);

  useEffect(() => {
    if (!note || noteContent === undefined) return;
    // A note with front matter waits for the reader, so its title and tags are
    // read before it is shown rather than a moment after.
    if (!fmLib && splitFrontMatter(noteContent).frontMatter) {
      void loadFrontMatterLib().then(setFmLib);
      return;
    }

    const version = readRef.current?.text === noteContent ? readRef.current.version : undefined;

    /**
     * `preserveEdits` applies only what the user has not already changed. The
     * read is asynchronous and their typing is not, so on the first seed the
     * two can collide; every later application is a remote revision, which
     * takes the note as a whole.
     */
    const apply = (preserveEdits = false) => {
      const { frontMatter: fm, blocks: parsed } = parseNote(noteContent);
      if (!preserveEdits || !blocksTouchedRef.current) {
        blocksRef.current = parsed;
        setBlocks(parsed);
      }
      if (!preserveEdits || !frontMatterTouchedRef.current) {
        frontMatterRef.current = fm;
        setFrontMatter(fm);
        syncedTagsRef.current = fm && fmLib ? fmLib.noteMeta(fm).tags : [];
      }
      if (!preserveEdits || !titleTouchedRef.current) {
        titleRef.current = note.name;
        setTitle(note.name);
      }
      lastSavedRef.current = { content: noteContent, title: note.name };
      appliedUpdatedAtRef.current = note.updatedAt;
      versionGuard.observe(version);
      seededRef.current = true;
      if (unsentRef.current) {
        const { rename } = unsentRef.current;
        unsentRef.current = null;
        if (rename && !titleTouchedRef.current) {
          titleRef.current = rename;
          setTitle(rename);
        }
        // Not what the server has, so there is something to save.
        lastSavedRef.current = { content: '', title: note.name };
        saveSoonRef.current();
        return;
      }
      preview.loaded(notePreviewSignature(noteContent), !!note.coverThumbnailUrl);
    };

    // Initial load seeds the editor, around anything the user has got to first.
    //
    // A note opened and renamed straight away is still waiting for its body
    // when the rename is made, and seeding on top of that put the server's name
    // back over what had just been typed. The rename was then not merely undone
    // on screen — the save that followed compared against the *server's* title,
    // found it unchanged, and sent no rename at all, so the note kept the old
    // name for good. What the server holds is still recorded either way,
    // because that is the baseline the next save compares against.
    if (!seededRef.current) {
      apply(true);
      return;
    }

    // The text those edits were made to is still what is stored, whatever its version is now.
    if (noteContent === lastSavedRef.current.content) versionGuard.observe(version);

    // Never overwrite edits the user is still making. Their next save is refused as stale, and
    // they choose which copy to keep.
    if (dirtyRef.current || savingRef.current) return;

    // Echo of our own save — nothing to apply, but the revision is now current.
    if (noteContent === lastSavedRef.current.content && note.name === lastSavedRef.current.title) {
      appliedUpdatedAtRef.current = note.updatedAt;
      return;
    }

    apply();
  }, [note, noteContent, contentUpdatedAt, preview, fmLib, versionGuard]);

  // Seal a note the server is holding in the clear. The read above is what
  // establishes that — plaintext bytes with a key in hand — and this writes
  // exactly those bytes back encrypted. Ordered after the seeding effect via
  // `seededRef` so the content on screen is the content being written.
  useEffect(() => {
    if (!serverPlaintextRef.current || sealDoneRef.current) return;
    if (!seededRef.current || noteContent === undefined) return;
    // The user is already editing: their autosave writes the newer content
    // encrypted, and this write would put the loaded copy back over it.
    if (dirtyRef.current || savingRef.current) return;
    sealDoneRef.current = true;
    awaitDek()
      .then((dek) => {
        if (!dek) return;
        return driveAutosaveEncryptedContent(
          noteId, noteContent, 'note.md', dek, versionGuard.check(),
        ).then((meta) => versionGuard.saved(meta.contentVersion));
        // `appliedUpdatedAtRef` is deliberately left alone: this write changes
        // how the body is stored, not what it says, so the revision the editor
        // is showing is still the one it applied. The re-read the next metadata
        // refetch triggers returns the same note, now decrypted.
      })
      .catch(() => {});
  }, [contentUpdatedAt, noteContent, noteId, awaitDek, versionGuard]);

  const save = useCallback(
    async (serialized: string, nextTitle: string) => {
      const seq = editSeqRef.current;
      const clearDirtyIfSettled = () => {
        if (editSeqRef.current === seq) dirtyRef.current = false;
      };

      if (
        serialized === lastSavedRef.current.content &&
        nextTitle === lastSavedRef.current.title
      ) {
        clearDirtyIfSettled();
        return;
      }
      setSaveStatus('saving');
      savingRef.current = true;
      try {
        const titleChanged = nextTitle !== lastSavedRef.current.title;
        // `awaitDek`, not `dekRef.current`. A save that lands while the key is
        // still being fetched — the first autosave after a reload, every time —
        // reads the ref as null, and this used to answer that by writing the
        // note in the clear. That is issue #95: the note then had no key ref,
        // so nothing ever came back to encrypt it. Waiting reports "no key"
        // only when the session is genuinely locked, and that is now a refusal
        // rather than a plaintext write.
        const dek = await awaitDek();
        if (!dek) throw new Error('no-dek');
        const check = versionGuard.check();
        const meta = await saveFile(
          { fileId: noteId, userId: currentUser?.id, name: 'note.md', dek, check, rename: titleChanged ? nextTitle : undefined },
          (onSealed) => driveAutosaveEncryptedContent(noteId, serialized, 'note.md', dek, check, { onSealed }),
        );
        versionGuard.saved(meta.contentVersion);
        lastSavedRef.current = { content: serialized, title: nextTitle };
        appliedUpdatedAtRef.current = meta.updatedAt;
        // The cache still has the note as it was read. Left there, the next refresh of the details
        // would put that back on screen over what was just saved.
        readRef.current = { text: serialized, version: meta.contentVersion };
        queryClient.setQueryData(['note', noteId], (n: typeof note) =>
          n && { ...n, name: nextTitle, updatedAt: meta.updatedAt, contentVersion: meta.contentVersion });
        queryClient.setQueriesData({ queryKey: ['note-content', noteId] }, serialized);
        clearDirtyIfSettled();
        setSaveStatus('saved');
        preview.saved(notePreviewSignature(serialized), !!meta.coverThumbnailUrl);

        // Title and the link graph are metadata, saved best-effort alongside
        // the (version-guarded) content write above — a failure here doesn't
        // roll back a content save that already succeeded.
        // Wiki links must be extracted from the plaintext here — once
        // encrypted, the server can no longer read `[[links]]` out of `content`.
        // `parseNote`, not `JSON.parse`: `serialized` is the Markdown body
        // that was just written, and parsing it as JSON throws — which happened
        // *after* the content write and so skipped the rename and the link
        // update below, leaving every note called "Untitled note" and every
        // wiki link unresolved.
        const saved = parseNote(serialized);
        const props = saved.frontMatter
          ? (await loadFrontMatterLib()).noteMeta(saved.frontMatter)
          : NO_FRONT_MATTER;
        const linkedTitles = extractWikiLinkTitles(saved.blocks);
        Promise.all([
          titleChanged ? filesystemApi.updateFile(noteId, { name: nextTitle }) : Promise.resolve(),
          // The note's own aliases ride with its links (issue #257), so [[Alias]]
          // elsewhere resolves to it. Always sent: a note with none clears them.
          linksApi.updateLinks(noteId, { linkedTitles, aliases: props.aliases })
            .then(() => queryClient.invalidateQueries({ queryKey: ['note-aliases'] })),
        ]).catch(() => {
          toast.error('Note saved, but the title or linked notes failed to update.');
        });
        // Front-matter tags are also Drive tags (issue #257). Only when they changed,
        // or on the first save, which brings a note written elsewhere into line.
        if (tagSyncPendingRef.current || !sameTags(props.tags, syncedTagsRef.current)) {
          const previous = syncedTagsRef.current;
          tagSyncPendingRef.current = false;
          syncedTagsRef.current = props.tags;
          syncFrontMatterTags(noteId, props.tags, previous)
            .then(() => {
              // What Drive's own tag picker refreshes after a change.
              queryClient.invalidateQueries({ queryKey: ['tags'] });
              queryClient.invalidateQueries({ queryKey: ['file-tags', noteId] });
              queryClient.invalidateQueries({ queryKey: ['tag-files'] });
            })
            .catch(() => {
              // Tried again on the next save.
              tagSyncPendingRef.current = true;
              syncedTagsRef.current = previous;
              toast.error('Note saved, but its tags failed to update in Drive.');
            });
        }

        queryClient.invalidateQueries({ queryKey: ['notes'] });
        queryClient.invalidateQueries({ queryKey: ['note-backlinks', noteId] });
        indexOnSave(currentUser?.id, {
          id: noteId,
          type: 'note',
          title: props.title ?? nextTitle,
          content: extractNoteText(serialized, props),
          updatedAt: new Date(meta.updatedAt).getTime(),
        });
        // Tell anyone else viewing this note to re-read it.
        broadcastFileUpdate();
      } catch (err) {
        if (err instanceof SavedOnDevice || isUnreachable(err)) {
          setSaveStatus(err instanceof SavedOnDevice ? 'device' : 'error');
          if (!debounceRef.current) saveSoonRef.current(SAVE_AGAIN_MS);
          return;
        }
        setSaveStatus('error');
        // Locked vault, or the keyring never reached this browser. The note is
        // still in the editor, so unlocking and saving again loses nothing.
        if (isMissingEncryptionKey(err)) {
          toast.warning(ENCRYPTION_WARNING_MESSAGE);
          return;
        }
        // Another device saved this note while we were editing. Overwriting it
        // is a choice the user makes (`VersionConflictDialog`), never autosave.
        versionGuard.handleError(err);
      } finally {
        savingRef.current = false;
      }
    },
    [noteId, queryClient, awaitDek, broadcastFileUpdate, currentUser?.id, versionGuard, toast, preview]
  );

  /**
   * Save what the editor holds when the timer fires, not what it held when the
   * change was made — the two differ whenever a title edit and a body edit land
   * in the same debounce window, and the second used to silently drop the
   * first. See `titleRef`/`blocksRef`.
   */
  function scheduleAutosave() {
    editSeqRef.current += 1;
    setSaveStatus('idle');
    saveSoonRef.current();
  }
  saveSoonRef.current = (delay = AUTOSAVE_DELAY_MS) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    dirtyRef.current = true;
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      void save(serializeNote(frontMatterRef.current, blocksRef.current), titleRef.current);
    }, delay);
  };

  // Back online: a save that is waiting need not wait any longer.
  useEffect(() => {
    const onOnline = () => { if (dirtyRef.current) saveSoonRef.current(0); };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);

  function handleBlocksChange(nextBlocks: Block[]) {
    blocksTouchedRef.current = true;
    blocksRef.current = nextBlocks;
    setBlocks(nextBlocks);
    scheduleAutosave();
  }

  function handleFrontMatterChange(next: FrontMatter | null) {
    frontMatterTouchedRef.current = true;
    frontMatterRef.current = next;
    setFrontMatter(next);
    scheduleAutosave();
  }

  function handleTitleChange(e: React.ChangeEvent<HTMLInputElement>) {
    const val = e.target.value;
    // A note whose front matter has a `title:` is shown by it, and editing the
    // title edits that, not the file name (issue #257).
    const fm = frontMatterRef.current;
    if (fm && fmLib && frontMatterTitleKey(fmLib, fm) !== null) {
      const next = fmLib.setProperty(fm.yaml, 'title', { kind: 'text', value: val });
      if (next !== null) {
        handleFrontMatterChange({ ...fm, yaml: next });
        return;
      }
    }
    titleTouchedRef.current = true;
    titleRef.current = val;
    setTitle(val);
    scheduleAutosave();
  }

  useEffect(() => {
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, []);

  const handleManualSave = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    save(serializeNote(frontMatterRef.current, blocksRef.current), titleRef.current);
  }, [save]);

  const handleBack = useCallback(async () => {
    if (debounceRef.current) { clearTimeout(debounceRef.current); debounceRef.current = null; }
    await save(serializeNote(frontMatterRef.current, blocksRef.current), titleRef.current);
    if (versionGuard.inConflict()) return;
    exitEditor();
  }, [save, exitEditor, versionGuard]);

  const handleNewNote = useCallback(async () => {
    const newNote = await createNote('Untitled note');
    router.push(`/notes/editor?id=${newNote.id}`);
  }, [router]);

  const handleDuplicate = useCallback(async () => {
    const serialized = serializeNote(frontMatterRef.current, blocks);
    // The copy is a new Drive row with no key of its own. This used to fall
    // back to a plaintext write when the vault was locked, producing a note
    // that could never be encrypted (issue #95); now it declines up front,
    // before an empty note has been created to strand.
    if (!(await canEncryptFor(currentUser?.id))) {
      toast.warning(ENCRYPTION_WARNING_MESSAGE);
      return;
    }
    const newNote = await createNote(`${title || 'Untitled note'} (copy)`);
    try {
      const dek = await mintFileKey(currentUser?.id, newNote.id);
      await driveAutosaveEncryptedContent(newNote.id, serialized, 'note.md', dek);
      await linksApi.updateLinks(newNote.id, { linkedTitles: extractWikiLinkTitles(blocks) });
    } catch {
      toast.error('Note duplicated, but its content failed to copy.');
    }
    queryClient.invalidateQueries({ queryKey: ['notes'] });
    router.push(`/notes/editor?id=${newNote.id}`);
  }, [blocks, title, currentUser?.id, queryClient, router, toast]);

  const handleCopyLink = useCallback(() => {
    copyNoteLink(noteId, title).then(
      () => toast.success('Link copied to clipboard'),
      () => toast.error('Failed to copy link'),
    );
  }, [noteId, title, toast]);

  const handleDelete = useCallback(async () => {
    await storageApi.deleteFile(noteId);
    queryClient.invalidateQueries({ queryKey: ['notes'] });
    toast.success('Note moved to trash');
    exitEditor();
  }, [noteId, queryClient, exitEditor, toast]);

  const handleExport = useCallback((format: 'md' | 'txt') => {
    const name = title || 'Untitled note';
    // Markdown keeps the front matter, so a note exported and imported elsewhere keeps its properties.
    const text = format === 'md' ? serializeNote(frontMatterRef.current, blocks) : extractNoteText(serializeBlocks(blocks));
    const blob = new Blob([text], { type: format === 'md' ? 'text/markdown' : 'text/plain' });
    downloadBlob(blob, `${name}.${format}`);
  }, [blocks, title]);

  const handlePrint = useCallback(() => {
    printNote(displayTitle, blocks);
  }, [displayTitle, blocks]);

  // Select-all needs to span every block, not just whichever one is being
  // edited — see BlockEditor's `selectAll` for why that has to go through an
  // imperative handle rather than plain browser/execCommand behaviour.
  const handleSelectAll = useCallback(() => {
    blockEditorRef.current?.selectAll();
  }, []);

  // Cut/copy/paste/undo/redo already work natively while a block is actively
  // focused. Save, Print and Select-all don't: Save/Print are the ones the
  // browser would otherwise intercept itself (Save Page As / a print of the
  // raw DOM instead of `printNote`'s formatted layout), and Select-all's
  // native Ctrl+A only ever reaches the one block currently in edit mode.
  useCommands({
    'notes.save': () => handleManualSave(),
    'notes.print': () => handlePrint(),
    // Leave the title field's own native select-all alone.
    'notes.selectAll': () => (document.activeElement === titleInputRef.current ? false : handleSelectAll()),
  });

  if (!noteId) return <div className={styles.message}>No note ID provided.</div>;
  if (isLoading) return <Spinner size="lg" overlay />;

  return (
    <div className={styles.editor}>
      {/* ── Toolbar ── */}
      <div className={styles.toolbar}>
        <HamburgerMenu
          titleInputRef={titleInputRef}
          onSave={handleManualSave}
          onNewNote={handleNewNote}
          onDuplicate={handleDuplicate}
          onCopyLink={handleCopyLink}
          onDelete={handleDelete}
          onExport={handleExport}
          onPrint={handlePrint}
          onSelectAll={handleSelectAll}
          onFormat={(action) => blockEditorRef.current?.applyFormat(action)}
          showBacklinks={showBacklinks}
          onToggleBacklinks={() => setShowBacklinks((v) => !v)}
          offline={keptOffline}
        />
        <button className={styles.backBtn} onClick={handleBack}>
          <ArrowLeft size={16} />
          Notes
        </button>
        <input
          ref={titleInputRef}
          className={styles.titleInput}
          data-tour="notes-title"
          value={displayTitle}
          onChange={handleTitleChange}
          placeholder="Untitled note"
          aria-label="Note title"
        />
        <div className={styles.toolbarRight}>
          <span className={styles.saveStatus}>
            {saveStatus === 'saving' && 'Saving…'}
            {saveStatus === 'saved' && 'Saved'}
            {saveStatus === 'device' && 'Saved on this device'}
            {saveStatus === 'error' && 'Save failed'}
          </span>
        </div>
      </div>

      {/* ── Main area ── */}
      <div className={styles.body}>
        <div className={styles.editorArea} data-tour="notes-editor" ref={editorAreaRef}>
          {frontMatter ? (
            <NoteProperties frontMatter={frontMatter} onChange={handleFrontMatterChange} initiallyAdding={startAdding} />
          ) : (
            <button
              type="button"
              className={propertyStyles.addProperties}
              onClick={() => {
                void loadFrontMatterLib().then(lib => {
                  setFmLib(lib);
                  setStartAdding(true);
                  handleFrontMatterChange({ yaml: '', close: '---' });
                });
              }}
            >
              <Plus size={13} aria-hidden="true" /> Add properties
            </button>
          )}
          <BlockEditor
            ref={blockEditorRef}
            blocks={blocks}
            onChange={handleBlocksChange}
            allNotes={allNotes}
            currentNoteId={noteId}
            onLinkClick={(id) => router.push(`/notes/editor?id=${id}`)}
          />
        </div>

        {/* ── Backlinks panel ── */}
        {showBacklinks && backlinks.length > 0 && (
          <aside className={styles.backlinks}>
            <p className={styles.backlinksHeading}>Linked from</p>
            <ul className={styles.backlinksList}>
              {backlinks.map((bl) => (
                <li key={bl.id}>
                  <button
                    className={styles.backlinkItem}
                    onClick={() => router.push(`/notes/editor?id=${bl.id}`)}
                  >
                    {bl.title}
                  </button>
                </li>
              ))}
            </ul>
          </aside>
        )}
      </div>

      <VersionConflictDialog guard={versionGuard} noun="note" onSave={handleManualSave} onReload={() => discardUnsent(noteId)} />
    </div>
  );
}
