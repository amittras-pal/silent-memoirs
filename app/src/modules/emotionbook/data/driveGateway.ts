import type { GoogleDriveStorage } from '../../../lib/storage';
import { EMOTIONBOOK_DIR } from './codec';

export interface RemoteFileMeta {
  name: string;
  id: string;
  md5Checksum: string | null;
  modifiedTime: string;
  size: number | null;
}

export interface EmotionBookDriveGateway {
  list(): Promise<RemoteFileMeta[]>;
  download(file: RemoteFileMeta): Promise<Uint8Array>;
  upload(name: string, bytes: Uint8Array): Promise<RemoteFileMeta>;
  trash(file: RemoteFileMeta): Promise<void>;
}

export function createGoogleDriveGateway(
  storage: GoogleDriveStorage
): EmotionBookDriveGateway {
  return {
    async list(): Promise<RemoteFileMeta[]> {
      const items = await storage.listDirectoryItems(EMOTIONBOOK_DIR);
      return items
        .filter((item) => !item.isFolder)
        .map((item) => ({
          name: item.name,
          id: item.id,
          md5Checksum: item.md5Checksum ?? null,
          modifiedTime: item.updatedAt,
          size: item.size ?? null,
        }));
    },

    async download(file: RemoteFileMeta): Promise<Uint8Array> {
      const bytes = await storage.downloadFileById(file.id);
      if (!bytes) {
        throw new Error(`EmotionBook file not found: ${file.name}`);
      }
      return bytes;
    },

    async upload(name: string, bytes: Uint8Array): Promise<RemoteFileMeta> {
      const result = await storage.uploadFile(`${EMOTIONBOOK_DIR}/${name}`, bytes);
      return {
        name,
        id: result.id,
        md5Checksum: result.md5Checksum,
        modifiedTime: result.modifiedTime,
        size: bytes.byteLength,
      };
    },

    async trash(file: RemoteFileMeta): Promise<void> {
      await storage.trashFileById(file.id, `${EMOTIONBOOK_DIR}/${file.name}`);
    },
  };
}
