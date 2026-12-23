import { createHash } from 'node:crypto';
import type { EmotionBookDriveGateway, RemoteFileMeta } from '../modules/emotionbook/data/driveGateway';

interface StoredFile {
  meta: RemoteFileMeta;
  bytes: Uint8Array;
}

export interface FakeDriveStats {
  listCalls: number;
  downloadCalls: number;
  uploadCalls: number;
  trashCalls: number;
  uploadedNames: string[];
  downloadedNames: string[];
  trashedNames: string[];
}

export class FakeDriveGateway implements EmotionBookDriveGateway {
  private readonly files = new Map<string, StoredFile>();
  private readonly trashed = new Map<string, StoredFile>();
  private nextId = 1;
  private stats: FakeDriveStats = {
    listCalls: 0,
    downloadCalls: 0,
    uploadCalls: 0,
    trashCalls: 0,
    uploadedNames: [],
    downloadedNames: [],
    trashedNames: [],
  };

  public onBeforeDownload?: (file: RemoteFileMeta) => Promise<void> | void;
  public onBeforeUpload?: (name: string, bytes: Uint8Array, callIndex: number) => Promise<void> | void;
  public onBeforeTrash?: (file: RemoteFileMeta) => Promise<void> | void;

  private md5Of(bytes: Uint8Array): string {
    return createHash('md5').update(bytes).digest('hex');
  }

  seedFile(name: string, bytes: Uint8Array, opts?: { id?: string; md5Checksum?: string | null }): RemoteFileMeta {
    const copy = bytes.slice();
    const id = opts?.id ?? `file-${this.nextId++}`;
    const meta: RemoteFileMeta = {
      name,
      id,
      md5Checksum: opts?.md5Checksum !== undefined ? opts.md5Checksum : this.md5Of(copy),
      modifiedTime: new Date().toISOString(),
      size: copy.byteLength,
    };
    this.files.set(name, { meta, bytes: copy });
    this.trashed.delete(name);
    return { ...meta };
  }

  getBytes(name: string): Uint8Array | null {
    const entry = this.files.get(name);
    return entry ? entry.bytes.slice() : null;
  }

  getTrashedBytes(name: string): Uint8Array | null {
    const entry = this.trashed.get(name);
    return entry ? entry.bytes.slice() : null;
  }

  hasFile(name: string): boolean {
    return this.files.has(name);
  }

  isTrashed(name: string): boolean {
    return this.trashed.has(name) && !this.files.has(name);
  }

  getStats(): FakeDriveStats {
    return {
      listCalls: this.stats.listCalls,
      downloadCalls: this.stats.downloadCalls,
      uploadCalls: this.stats.uploadCalls,
      trashCalls: this.stats.trashCalls,
      uploadedNames: [...this.stats.uploadedNames],
      downloadedNames: [...this.stats.downloadedNames],
      trashedNames: [...this.stats.trashedNames],
    };
  }

  resetStats(): void {
    this.stats = {
      listCalls: 0,
      downloadCalls: 0,
      uploadCalls: 0,
      trashCalls: 0,
      uploadedNames: [],
      downloadedNames: [],
      trashedNames: [],
    };
  }

  async list(): Promise<RemoteFileMeta[]> {
    this.stats.listCalls++;
    return Array.from(this.files.values()).map((entry) => ({ ...entry.meta }));
  }

  async download(file: RemoteFileMeta): Promise<Uint8Array> {
    this.stats.downloadCalls++;
    this.stats.downloadedNames.push(file.name);
    await this.onBeforeDownload?.(file);
    const entry = Array.from(this.files.values()).find((item) => item.meta.id === file.id);
    if (!entry) {
      throw new Error(`EmotionBook file not found: ${file.name}`);
    }
    return entry.bytes.slice();
  }

  async upload(name: string, bytes: Uint8Array): Promise<RemoteFileMeta> {
    this.stats.uploadCalls++;
    this.stats.uploadedNames.push(name);
    await this.onBeforeUpload?.(name, bytes, this.stats.uploadCalls);
    const copy = bytes.slice();
    const existing = this.files.get(name);
    const meta: RemoteFileMeta = {
      name,
      id: existing ? existing.meta.id : `file-${this.nextId++}`,
      md5Checksum: this.md5Of(copy),
      modifiedTime: new Date().toISOString(),
      size: copy.byteLength,
    };
    this.files.set(name, { meta, bytes: copy });
    this.trashed.delete(name);
    return { ...meta };
  }

  async trash(file: RemoteFileMeta): Promise<void> {
    this.stats.trashCalls++;
    this.stats.trashedNames.push(file.name);
    await this.onBeforeTrash?.(file);
    const entry = this.files.get(file.name);
    if (entry) {
      this.files.delete(file.name);
      this.trashed.set(file.name, entry);
    }
  }
}
