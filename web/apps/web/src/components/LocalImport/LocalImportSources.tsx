'use client';

/**
 * Where the files come from: this computer (drop, or the two pickers), another
 * cloud drive's .zip download (#145) and, optionally, Google Takeout, which
 * has its own page.
 *
 * A .zip from this computer is uploaded as the file it is; only one chosen
 * under "From another cloud" is opened and its contents imported, since a zip
 * someone keeps in their files is not a request to unpack it.
 */

import React, { useCallback, useId, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { FileArchive, FolderUp, Files, Package } from 'lucide-react';
import { Button, Spinner } from '@neutrino/ui';
import { usePreference } from '@neutrino/preferences';
import {
  CLOUD_EXPORT_PROVIDERS,
  cloudExportProvider,
  pickedFromDataTransfer,
  pickedFromFileList,
  type CloudProviderId,
  type PickedFile,
} from '@/lib/localImport';
import { FolderPickNote } from './FolderPickNote';
import styles from './LocalImport.module.css';

export interface LocalImportSourcesProps {
  showTakeout: boolean;
  scanning: boolean;
  disabled: boolean;
  onPicked(picked: PickedFile[]): void;
  onPickedAsync(picked: Promise<PickedFile[]>): void;
  /** .zip downloads from another cloud drive, to be opened and imported. */
  onArchives(files: File[]): void;
}

/** `webkitdirectory` is non-standard, so React's types do not know it; set it on the element. */
function folderInputRef(el: HTMLInputElement | null) {
  if (!el) return;
  el.setAttribute('webkitdirectory', '');
  el.setAttribute('directory', '');
}

export function LocalImportSources({
  showTakeout,
  scanning,
  disabled,
  onPicked,
  onPickedAsync,
  onArchives,
}: LocalImportSourcesProps) {
  const router = useRouter();
  const folderInput = useRef<HTMLInputElement | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const archiveInput = useRef<HTMLInputElement | null>(null);
  const [providerId, setProviderId] = useState<CloudProviderId>('nextcloud');
  const provider = cloudExportProvider(providerId);
  const [dragging, setDragging] = useState(false);
  const [noteDismissed, setNoteDismissed] = usePreference('import.folderNoteDismissed');
  const [noteOpen, setNoteOpen] = useState(false);
  const id = useId();
  const computerHeading = `${id}-computer`;
  const googleHeading = `${id}-google`;
  const cloudHeading = `${id}-cloud`;

  const fromInput = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const list = e.target.files;
      if (list && list.length > 0) onPicked(pickedFromFileList(list));
      // Let the same folder be chosen again after a Clear.
      e.target.value = '';
    },
    [onPicked],
  );

  const fromArchiveInput = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const list = e.target.files;
      if (list && list.length > 0) onArchives(Array.from(list));
      e.target.value = '';
    },
    [onArchives],
  );

  const onDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragging(false);
      if (disabled) return;
      // Called synchronously: the entries must be read before the event returns.
      onPickedAsync(pickedFromDataTransfer(e.dataTransfer));
    },
    [disabled, onPickedAsync],
  );

  return (
    <div className={`${styles.sources} ${showTakeout ? '' : styles.sourcesSingle}`}>
      <section className={styles.card} aria-labelledby={computerHeading}>
        <h3 id={computerHeading} className={styles.cardTitle}>
          From this computer
        </h3>
        <div
          role="region"
          aria-label="Drop folders or files to import"
          className={`${styles.dropArea} ${dragging ? styles.dropAreaActive : ''}`}
          data-testid="local-import-drop-area"
          onDragOver={(e) => {
            e.preventDefault();
            if (!disabled) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          {scanning ? (
            <div className={styles.scanning}>
              <Spinner size="sm" />
              <span>Looking through your files…</span>
            </div>
          ) : (
            <>
              <FolderUp size={28} aria-hidden="true" className={styles.dropIcon} />
              <p className={styles.dropTitle}>Drag folders here</p>
              <p className={styles.dropText}>
                We look first, then you choose where each kind of file goes. Nothing is uploaded before that.
              </p>
              <div className={styles.pickButtons}>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<FolderUp size={14} aria-hidden="true" />}
                  onClick={() => (noteDismissed ? folderInput.current?.click() : setNoteOpen(true))}
                  disabled={disabled}
                >
                  Choose folders
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<Files size={14} aria-hidden="true" />}
                  onClick={() => fileInput.current?.click()}
                  disabled={disabled}
                >
                  Choose files
                </Button>
              </div>
            </>
          )}
          <input
            ref={(el) => {
              folderInput.current = el;
              folderInputRef(el);
            }}
            type="file"
            multiple
            hidden
            tabIndex={-1}
            aria-hidden="true"
            data-testid="local-import-folder-input"
            onChange={fromInput}
          />
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            tabIndex={-1}
            aria-hidden="true"
            data-testid="local-import-file-input"
            onChange={fromInput}
          />
        </div>
        <FolderPickNote
          open={noteOpen}
          onClose={() => setNoteOpen(false)}
          onContinue={(dontShowAgain) => {
            setNoteOpen(false);
            if (dontShowAgain) setNoteDismissed(true);
            folderInput.current?.click();
          }}
        />
      </section>

      {showTakeout && (
        <section className={styles.card} aria-labelledby={googleHeading}>
          <h3 id={googleHeading} className={styles.cardTitle}>
            From Google
          </h3>
          <p className={styles.cardText}>
            Import a Google Takeout archive: Drive documents, sheets and slides, Keep notes and Google Photos, with
            their original dates.
          </p>
          <div>
            <Button
              variant="secondary"
              size="sm"
              icon={<Package size={14} aria-hidden="true" />}
              onClick={() => router.push('/import')}
            >
              Open Takeout import
            </Button>
          </div>
        </section>
      )}

      <section className={`${styles.card} ${styles.cardWide}`} aria-labelledby={cloudHeading}>
        <h3 id={cloudHeading} className={styles.cardTitle}>
          From another cloud
        </h3>
        <p className={styles.cardText}>
          Download your files from another cloud drive as a .zip and choose it here. It is opened on this device and
          its folders are recreated, encrypted, the same as a folder from this computer.
        </p>
        <label className={styles.providerField}>
          <span>Moving from</span>
          <select
            className={styles.providerSelect}
            value={providerId}
            onChange={(e) => setProviderId(e.target.value as CloudProviderId)}
            data-testid="cloud-export-provider"
          >
            {CLOUD_EXPORT_PROVIDERS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <ol className={styles.providerSteps} aria-label={`Getting your files out of ${provider.name}`}>
          {provider.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        {provider.note && <p className={styles.providerNote}>{provider.note}</p>}
        <p className={styles.providerNote}>
          Have its desktop app? The folder it syncs is already on this computer: choose that under From this computer
          instead.
        </p>
        <div>
          <Button
            variant="secondary"
            size="sm"
            icon={<FileArchive size={14} aria-hidden="true" />}
            onClick={() => archiveInput.current?.click()}
            disabled={disabled || scanning}
          >
            Choose .zip download
          </Button>
          <input
            ref={archiveInput}
            type="file"
            multiple
            accept=".zip,application/zip"
            hidden
            tabIndex={-1}
            aria-hidden="true"
            data-testid="cloud-export-input"
            onChange={fromArchiveInput}
          />
        </div>
      </section>
    </div>
  );
}
