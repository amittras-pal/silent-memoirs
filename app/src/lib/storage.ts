export interface JournalEntry {
  id: string;
  title: string;
  plaintext: string;
  date: string; // YYYY-MM-DD
  mediaIds: string[];
}

export interface StorageDirectoryItem {
  id: string;
  path: string;
  name: string;
  isFolder: boolean;
  updatedAt: string;
  md5Checksum?: string | null;
  size?: number | null;
}

export interface UploadResult {
  id: string;
  md5Checksum: string | null;
  modifiedTime: string;
}

interface DriveFileMetadata {
  id: string;
  name: string;
  mimeType?: string;
  modifiedTime?: string;
  md5Checksum?: string | null;
  size?: string | number | null;
}

interface DriveListResponse {
  nextPageToken?: unknown;
  files?: DriveFileMetadata[];
}

export interface StorageProvider {
  uploadFile(path: string, data: Blob | Uint8Array, mimeType?: string): Promise<UploadResult>;
  downloadFile(path: string): Promise<Uint8Array | null>;
  listDirectoryItems(pathPrefix: string): Promise<StorageDirectoryItem[]>;
  listFiles(pathPrefix: string): Promise<string[]>;
  deleteFile(path: string): Promise<void>;
}

export class UnauthorizedError extends Error {
  constructor(message = 'Unauthorized') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export class GoogleDriveStorage implements StorageProvider {
  private accessToken: string;
  private pathCache: Map<string, string> = new Map(); // path -> fileId
  private rootFolder = 'silent-memoirs';
  public onTokenRefresh?: () => Promise<string>;

  constructor(accessToken: string) {
    this.accessToken = accessToken;
  }

  public updateToken(newToken: string) {
    this.accessToken = newToken;
  }

  private async authenticatedFetch(url: string, options: RequestInit = {}): Promise<Response> {
    let res = await fetch(url, {
      ...options,
      headers: {
        ...options.headers,
        Authorization: `Bearer ${this.accessToken}`,
      },
    });

    if (res.status === 401 && this.onTokenRefresh) {
      try {
        const newToken = await this.onTokenRefresh();
        this.updateToken(newToken);
        res = await fetch(url, {
          ...options,
          headers: {
            ...options.headers,
            Authorization: `Bearer ${this.accessToken}`,
          },
        });
      } catch (e) {
        console.error("Token refresh failed during intercept", e);
        throw new UnauthorizedError();
      }
    }

    return res;
  }

  private async fetchAPI(endpoint: string, options: RequestInit = {}) {
    const res = await this.authenticatedFetch(`https://www.googleapis.com/drive/v3${endpoint}`, options);
    if (!res.ok) {
      if (res.status === 401) throw new UnauthorizedError();
      if (res.status === 404) return null;
      throw new Error(`Google Drive API Error (${res.status}): ${res.statusText}`);
    }
    return res;
  }

  private getFullPath(path: string): string {
    if (path.startsWith(`${this.rootFolder}/`)) return path;
    return `${this.rootFolder}/${path}`.replace(/\/+/g, '/');
  }

  private normalizeCachePath(path: string): string {
    return path.split('/').filter(Boolean).join('/');
  }

  private async getFileIdByPath(path: string): Promise<string | null> {
    const normalizedPath = this.normalizeCachePath(path);
    if (this.pathCache.has(normalizedPath)) return this.pathCache.get(normalizedPath)!;

    const parts = normalizedPath.split('/').filter(Boolean);
    let currentParentId = 'root';
    let currentPath = '';

    for (const part of parts) {
      currentPath = currentPath ? `${currentPath}/${part}` : part;

      if (this.pathCache.has(currentPath)) {
        currentParentId = this.pathCache.get(currentPath)!;
        continue;
      }

      const q = `name='${part}' and '${currentParentId}' in parents and trashed=false`;
      const res = await this.fetchAPI(`/files?q=${encodeURIComponent(q)}&fields=files(id,mimeType)`);
      if (!res) return null;
      const data = await res.json();
      
      if (data.files && data.files.length > 0) {
        currentParentId = data.files[0].id;
        this.pathCache.set(currentPath, currentParentId);
      } else {
        return null;
      }
    }

    this.pathCache.set(normalizedPath, currentParentId);
    return currentParentId;
  }

  private async createFolder(name: string, parentId: string = 'root'): Promise<string> {
    const metadata = {
      name: name,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId]
    };
    const res = await this.authenticatedFetch('https://www.googleapis.com/drive/v3/files', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(metadata)
    });
    if (!res.ok) {
      if (res.status === 401) throw new UnauthorizedError();
      throw new Error(`Google Drive API Error (${res.status}): ${res.statusText}`);
    }
    const data = await res.json();
    return data.id;
  }

  private async ensurePathFolders(path: string): Promise<string> {
    const normalizedPath = this.normalizeCachePath(path);
    const parts = normalizedPath.split('/').filter(Boolean);
    parts.pop(); // Remove the filename itself
    
    let currentParentId = 'root';
    let currentPath = '';

    for (const part of parts) {
      currentPath = currentPath ? `${currentPath}/${part}` : part;

      if (this.pathCache.has(currentPath)) {
        currentParentId = this.pathCache.get(currentPath)!;
        continue;
      }

      const existingId = await this.getFileIdByPath(currentPath);
      if (existingId) {
        currentParentId = existingId;
      } else {
        currentParentId = await this.createFolder(part, currentParentId);
        this.pathCache.set(currentPath, currentParentId);
      }
    }
    return currentParentId;
  }

  async uploadFile(path: string, data: Blob | Uint8Array, mimeType = 'application/octet-stream'): Promise<UploadResult> {
    const fullPath = this.getFullPath(path);
    const normalizedPath = this.normalizeCachePath(fullPath);
    let existingId = await this.getFileIdByPath(fullPath);
    const parentId = await this.ensurePathFolders(fullPath);
    const filename = fullPath.split('/').pop()!;

    const performUpload = async (targetId: string | null) => {
      const metadata = {
        name: filename,
        ...(targetId ? {} : { parents: [parentId] }),
      };

      const form = new FormData();
      const filePart: BlobPart = data instanceof Blob ? data : new Uint8Array(data);
      form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
      form.append('file', new Blob([filePart], { type: mimeType }));

      const url = targetId
        ? `https://www.googleapis.com/upload/drive/v3/files/${targetId}?uploadType=multipart&fields=id,md5Checksum,modifiedTime`
        : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,md5Checksum,modifiedTime`;

      return this.authenticatedFetch(url, {
        method: targetId ? 'PATCH' : 'POST',
        body: form,
      });
    };

    let res = await performUpload(existingId);
    if (existingId && res.status === 404) {
      this.pathCache.delete(normalizedPath);
      existingId = null;
      res = await performUpload(null);
    }

    if (!res.ok) {
      if (res.status === 401) throw new UnauthorizedError();
      throw new Error(`Upload failed (${res.status})`);
    }
    const responseData = (await res.json()) as {
      id: string;
      md5Checksum?: string | null;
      modifiedTime?: string;
    };
    this.pathCache.set(normalizedPath, responseData.id);
    return {
      id: responseData.id,
      md5Checksum: typeof responseData.md5Checksum === 'string' ? responseData.md5Checksum : null,
      modifiedTime: typeof responseData.modifiedTime === 'string' ? responseData.modifiedTime : new Date().toISOString(),
    };
  }

  async downloadFile(path: string): Promise<Uint8Array | null> {
    const fileId = await this.getFileIdByPath(this.getFullPath(path));
    if (!fileId) return null;

    return this.downloadFileById(fileId);
  }

  async downloadFileById(fileId: string): Promise<Uint8Array | null> {
    if (!fileId) return null;

    const res = await this.fetchAPI(`/files/${encodeURIComponent(fileId)}?alt=media`);
    if (!res) return null;
    const arrayBuffer = await res.arrayBuffer();
    return new Uint8Array(arrayBuffer);
  }

  async listDirectoryItems(pathPrefix: string): Promise<StorageDirectoryItem[]> {
    const fullPrefix = this.getFullPath(pathPrefix);
    const parentId = await this.getFileIdByPath(fullPrefix);
    if (!parentId) return [];

    const q = `'${parentId}' in parents and trashed=false`;
    const cleanPrefix = pathPrefix.replace(/\/$/, "");
    const items: StorageDirectoryItem[] = [];
    let pageToken: string | undefined;

    do {
      const pageTokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
      const res = await this.fetchAPI(
        `/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,mimeType,modifiedTime,md5Checksum,size)&pageSize=1000${pageTokenParam}`
      );
      if (!res) {
        if (pageToken) {
          throw new Error('Google Drive API Error (404): Directory changed during listing.');
        }
        break;
      }

      const data = (await res.json()) as DriveListResponse;
      for (const f of data.files || []) {
        if (f.id) {
          this.pathCache.set(this.normalizeCachePath(`${fullPrefix}/${f.name}`), f.id);
        }
        const parsedSize = typeof f.size === 'string' && f.size.trim() !== ''
          ? Number(f.size)
          : typeof f.size === 'number'
            ? f.size
            : null;
        items.push({
          id: f.id,
          path: cleanPrefix ? `${cleanPrefix}/${f.name}` : f.name,
          name: f.name,
          isFolder: f.mimeType === 'application/vnd.google-apps.folder',
          updatedAt: f.modifiedTime || new Date().toISOString(),
          md5Checksum: typeof f.md5Checksum === 'string' ? f.md5Checksum : null,
          size: parsedSize !== null && Number.isFinite(parsedSize) ? parsedSize : null,
        });
      }

      pageToken = typeof data.nextPageToken === 'string' && data.nextPageToken
        ? data.nextPageToken
        : undefined;
    } while (pageToken);

    return items;
  }

  async listFiles(pathPrefix: string): Promise<string[]> {
    const entries = await this.listDirectoryItems(pathPrefix);
    return entries.map((entry) => entry.path);
  }

  async deleteFile(path: string): Promise<void> {
    const fullPath = this.getFullPath(path);
    const fileId = await this.getFileIdByPath(fullPath);
    if (!fileId) return;

    await this.fetchAPI(`/files/${fileId}`, { method: 'DELETE' });
    this.pathCache.delete(this.normalizeCachePath(fullPath));
  }

  async trashFileById(fileId: string, path?: string): Promise<void> {
    if (!fileId) return;

    await this.fetchAPI(`/files/${encodeURIComponent(fileId)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ trashed: true }),
    });
    if (path) {
      const normalized = this.normalizeCachePath(this.getFullPath(path));
      if (this.pathCache.get(normalized) === fileId) {
        this.pathCache.delete(normalized);
      }
      return;
    }
    for (const [cachedPath, cachedId] of this.pathCache) {
      if (cachedId === fileId) {
        this.pathCache.delete(cachedPath);
      }
    }
  }

  async trashFile(path: string): Promise<void> {
    const fullPath = this.getFullPath(path);
    const fileId = await this.getFileIdByPath(fullPath);
    if (!fileId) return;

    await this.trashFileById(fileId, path);
  }
}
