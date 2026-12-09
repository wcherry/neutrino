/**
 * Reading a bookmark file (`.webloc`, `.url`) from Drive or a team space, to
 * open or preview the address it holds. See `lib/linkFile.ts`.
 */

import { initSodium, loadKeyPair } from '@neutrino/e2e-crypto';
import { authApi } from '@neutrino/auth';
import { downloadAndDecryptFile, encryptionApi, storageApi, type FileItem } from '@neutrino/api-drive';
import { parseLinkFile } from '@/lib/linkFile';

async function plainBytes(fileId: string): Promise<Uint8Array> {
  return new Uint8Array(await (await storageApi.fetchPreviewBlob(fileId)).arrayBuffer());
}

async function decrypt(fileId: string, userId: string | null | undefined): Promise<Uint8Array | null> {
  const id = userId ?? (await authApi.getProfile()).id;
  await initSodium();
  if (!loadKeyPair(id)) throw new Error('No local keypair — cannot decrypt file');
  return downloadAndDecryptFile(fileId, id);
}

/** A Drive file's plaintext bytes, decrypted when the file is encrypted. */
export async function readDriveFileBytes(file: FileItem, userId: string | null | undefined): Promise<Uint8Array> {
  if (!file.encryptedMetadata) return plainBytes(file.id);
  const bytes = await decrypt(file.id, userId);
  if (!bytes) throw new Error('Failed to decrypt file');
  return bytes;
}

/**
 * A team file's plaintext bytes. A team row does not say whether the file is
 * encrypted, so its key decides: a file with no key for the caller is plain.
 * (One whose key the caller lacks is `keyMissing`, and never reaches here.)
 */
export async function readTeamFileBytes(fileId: string, userId: string | null | undefined): Promise<Uint8Array> {
  // Asked before anything needs this device's keypair: a plain file opens on a
  // device that has none.
  if (!(await encryptionApi.getFileKey(fileId))) return plainBytes(fileId);
  const bytes = await decrypt(fileId, userId);
  if (!bytes) throw new Error('Failed to decrypt file');
  return bytes;
}

/** The address a Drive bookmark holds, or null when it has none Neutrino will open. */
export async function readLinkFileUrl(file: FileItem, userId: string | null | undefined): Promise<string | null> {
  return parseLinkFile(await readDriveFileBytes(file, userId));
}
