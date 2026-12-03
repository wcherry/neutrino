/**
 * The cloud drives whose downloads the local import reads (#145), and how to
 * get one out of each.
 *
 * Nothing is provider-specific past these words: every one of them hands over
 * a .zip of the folder tree (`archive.ts`), and Office files inside open in
 * Docs, Sheets and Slides as they are. What differs is where the Download
 * button is, how big a download the provider will make, and which of its own
 * formats open nowhere else.
 */

export type CloudProviderId = 'nextcloud' | 'onedrive' | 'dropbox' | 'box' | 'icloud';

export interface CloudExportProvider {
  id: CloudProviderId;
  name: string;
  /** Getting the .zip, in order. */
  steps: string[];
  /** What does not come across as the user might expect. */
  note?: string;
}

export const CLOUD_EXPORT_PROVIDERS: CloudExportProvider[] = [
  {
    id: 'nextcloud',
    name: 'Nextcloud',
    steps: [
      'Open Files in your Nextcloud in a browser.',
      'Tick the folders and files to bring across, or the box above the list for everything.',
      'Choose Download. Nextcloud makes one .zip of the selection.',
    ],
  },
  {
    id: 'onedrive',
    name: 'OneDrive',
    steps: [
      'Open onedrive.com and sign in.',
      'Select the folders and files to bring across, then choose Download.',
      'OneDrive makes a .zip when you download a folder or several items. A very large selection may have to be downloaded in parts.',
    ],
  },
  {
    id: 'dropbox',
    name: 'Dropbox',
    steps: [
      'Open dropbox.com and sign in.',
      'Select the folders and files to bring across, then choose Download.',
      'Dropbox makes a .zip. It will not make one of a very large folder from the website; download such a folder a part at a time.',
    ],
  },
  {
    id: 'box',
    name: 'Box',
    steps: [
      'Open box.com and sign in.',
      'Select the folders and files to bring across, then choose Download.',
      'Box makes a .zip when you download a folder or several items.',
    ],
    note: 'Box Notes download in Box’s own format, which no Neutrino app opens. They are kept in Drive as files.',
  },
  {
    id: 'icloud',
    name: 'iCloud Drive',
    steps: [
      'Go to privacy.apple.com, sign in and choose Request a copy of your data.',
      'Select iCloud Drive, and iCloud Photos if you want your pictures, then complete the request.',
      'Apple emails you when the copy is ready, which can take several days. It comes as numbered .zip parts: download every part and choose them all together.',
    ],
    note: 'Pages, Numbers and Keynote files are kept in Drive as files, but open in no Neutrino app. To edit one here, export it from Pages, Numbers or Keynote as a Word, Excel or PowerPoint file first.',
  },
];

export function cloudExportProvider(id: CloudProviderId): CloudExportProvider {
  return CLOUD_EXPORT_PROVIDERS.find((p) => p.id === id) ?? CLOUD_EXPORT_PROVIDERS[0];
}
