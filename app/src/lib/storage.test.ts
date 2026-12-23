import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleDriveStorage, UnauthorizedError } from './storage';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function bytesResponse(bytes: Uint8Array, status = 200): Response {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Response(copy, { status });
}

function queryOf(url: string): string {
  return new URL(url).searchParams.get('q') ?? '';
}

describe('GoogleDriveStorage (WP-2)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('pages through listDirectoryItems, parses metadata, and seeds pathCache for downloads', async () => {
    const calls: string[] = [];
    const payload = new Uint8Array([1, 2, 3, 4]);

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      const q = queryOf(url);

      if (q.includes("name='silent-memoirs'")) {
        return jsonResponse({ files: [{ id: 'root-id', mimeType: 'application/vnd.google-apps.folder' }] });
      }
      if (q.includes("name='emotionbook'")) {
        return jsonResponse({ files: [{ id: 'eb-id', mimeType: 'application/vnd.google-apps.folder' }] });
      }
      if (url.includes('pageSize=1000') && !url.includes('pageToken=')) {
        return jsonResponse({
          nextPageToken: 'page-2',
          files: [
            {
              id: 'file-1',
              name: '2026-11.age',
              mimeType: 'application/octet-stream',
              modifiedTime: '2026-11-30T10:00:00.000Z',
              md5Checksum: 'md5-1',
              size: '2048',
            },
            {
              id: 'sub-dir',
              name: 'archive',
              mimeType: 'application/vnd.google-apps.folder',
              modifiedTime: '2026-11-01T00:00:00.000Z',
            },
          ],
        });
      }
      if (url.includes('pageToken=page-2')) {
        return jsonResponse({
          files: [
            {
              id: 'file-2',
              name: '2026-12.age',
              mimeType: 'application/octet-stream',
              modifiedTime: '2026-12-20T12:00:00.000Z',
              md5Checksum: 'md5-2',
              size: 4096,
            },
          ],
        });
      }
      if (url.includes('/files/file-2?alt=media')) {
        return bytesResponse(payload);
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    vi.stubGlobal('fetch', fetchMock);
    const storage = new GoogleDriveStorage('tok-1');
    const items = await storage.listDirectoryItems('emotionbook');

    expect(items).toEqual([
      {
        id: 'file-1',
        path: 'emotionbook/2026-11.age',
        name: '2026-11.age',
        isFolder: false,
        updatedAt: '2026-11-30T10:00:00.000Z',
        md5Checksum: 'md5-1',
        size: 2048,
      },
      {
        id: 'sub-dir',
        path: 'emotionbook/archive',
        name: 'archive',
        isFolder: true,
        updatedAt: '2026-11-01T00:00:00.000Z',
        md5Checksum: null,
        size: null,
      },
      {
        id: 'file-2',
        path: 'emotionbook/2026-12.age',
        name: '2026-12.age',
        isFolder: false,
        updatedAt: '2026-12-20T12:00:00.000Z',
        md5Checksum: 'md5-2',
        size: 4096,
      },
    ]);

    const listCalls = calls.filter((u) => u.includes('pageSize=1000'));
    expect(listCalls).toHaveLength(2);
    expect(listCalls[0]).toContain(
      'fields=nextPageToken,files(id,name,mimeType,modifiedTime,md5Checksum,size)'
    );

    const callsBeforeDownload = calls.length;
    const downloaded = await storage.downloadFile('emotionbook/2026-12.age');
    expect(downloaded).toEqual(payload);
    // Path cache seeded by listDirectoryItems skips files.list lookup.
    expect(calls.slice(callsBeforeDownload)).toEqual([
      'https://www.googleapis.com/drive/v3/files/file-2?alt=media',
    ]);
  });

  it('requests upload fields metadata, uses POST then PATCH, and returns UploadResult', async () => {
    const requests: Array<{ url: string; method: string }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const q = queryOf(url);
        requests.push({ url, method });

        if (q.includes("name='silent-memoirs'")) {
          return jsonResponse({ files: [{ id: 'root-id', mimeType: 'application/vnd.google-apps.folder' }] });
        }
        if (q.includes("name='emotionbook'")) {
          return jsonResponse({ files: [{ id: 'eb-id', mimeType: 'application/vnd.google-apps.folder' }] });
        }
        if (q.includes("name='2026-12.age'")) {
          return jsonResponse({ files: [] });
        }
        if (url.includes('/upload/drive/v3/files?')) {
          return jsonResponse({
            id: 'uploaded-1',
            md5Checksum: 'abc123',
            modifiedTime: '2026-12-22T09:00:00.000Z',
          });
        }
        if (url.includes('/upload/drive/v3/files/uploaded-1?')) {
          return jsonResponse({
            id: 'uploaded-1',
            md5Checksum: 'def456',
            modifiedTime: '2026-12-22T10:00:00.000Z',
          });
        }

        throw new Error(`Unexpected fetch: ${method} ${url}`);
      })
    );

    const storage = new GoogleDriveStorage('tok-1');
    const first = await storage.uploadFile('emotionbook/2026-12.age', new Uint8Array([1, 2]));
    expect(first).toEqual({
      id: 'uploaded-1',
      md5Checksum: 'abc123',
      modifiedTime: '2026-12-22T09:00:00.000Z',
    });

    const second = await storage.uploadFile('emotionbook/2026-12.age', new Uint8Array([3, 4]));
    expect(second).toEqual({
      id: 'uploaded-1',
      md5Checksum: 'def456',
      modifiedTime: '2026-12-22T10:00:00.000Z',
    });

    const uploadReqs = requests.filter((r) => r.url.includes('/upload/drive/v3/files'));
    expect(uploadReqs).toEqual([
      {
        url: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,md5Checksum,modifiedTime',
        method: 'POST',
      },
      {
        url: 'https://www.googleapis.com/upload/drive/v3/files/uploaded-1?uploadType=multipart&fields=id,md5Checksum,modifiedTime',
        method: 'PATCH',
      },
    ]);
  });

  it('supports downloadFileById and handles empty id or 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('missing')) {
          return new Response('', { status: 404 });
        }
        return bytesResponse(new Uint8Array([9, 8, 7]));
      })
    );

    const storage = new GoogleDriveStorage('tok-1');
    expect(await storage.downloadFileById('')).toBeNull();
    expect(await storage.downloadFileById('missing')).toBeNull();
    expect(await storage.downloadFileById('file/with space')).toEqual(new Uint8Array([9, 8, 7]));
  });

  it('trashFile sends PATCH trashed:true and evicts pathCache entry', async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    let lookupCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const q = queryOf(url);
        requests.push({
          url,
          method,
          body: typeof init?.body === 'string' ? init.body : undefined,
        });

        if (q.includes("name='silent-memoirs'")) {
          return jsonResponse({ files: [{ id: 'root-id', mimeType: 'application/vnd.google-apps.folder' }] });
        }
        if (q.includes("name='emotionbook'")) {
          return jsonResponse({ files: [{ id: 'eb-id', mimeType: 'application/vnd.google-apps.folder' }] });
        }
        if (q.includes("name='2025.age'")) {
          lookupCount++;
          return jsonResponse({
            files: lookupCount === 1 ? [{ id: 'legacy-1', mimeType: 'application/octet-stream' }] : [],
          });
        }
        if (url.endsWith('/files/legacy-1') && method === 'PATCH') {
          return jsonResponse({ id: 'legacy-1', trashed: true });
        }

        throw new Error(`Unexpected fetch: ${method} ${url}`);
      })
    );

    const storage = new GoogleDriveStorage('tok-1');
    await storage.trashFile('emotionbook/2025.age');

    const patchCall = requests.find((r) => r.method === 'PATCH');
    expect(patchCall).toEqual({
      url: 'https://www.googleapis.com/drive/v3/files/legacy-1',
      method: 'PATCH',
      body: JSON.stringify({ trashed: true }),
    });

    // Subsequent download re-queries Drive because trashFile removed the cache entry.
    expect(await storage.downloadFile('emotionbook/2025.age')).toBeNull();
    expect(lookupCount).toBe(2);
  });

  it('refreshes token once on 401 and throws UnauthorizedError when refresh fails or absent', async () => {
    const authHeaders: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        authHeaders.push(headers.Authorization);
        if (headers.Authorization === 'Bearer expired-token') {
          return new Response('', { status: 401 });
        }
        return bytesResponse(new Uint8Array([42]));
      })
    );

    const storage = new GoogleDriveStorage('expired-token');
    await expect(storage.downloadFileById('f1')).rejects.toBeInstanceOf(UnauthorizedError);

    storage.onTokenRefresh = async () => 'fresh-token';
    expect(await storage.downloadFileById('f1')).toEqual(new Uint8Array([42]));
    expect(authHeaders).toEqual([
      'Bearer expired-token',
      'Bearer expired-token',
      'Bearer fresh-token',
    ]);

    const failingStorage = new GoogleDriveStorage('expired-token');
    failingStorage.onTokenRefresh = async () => {
      throw new Error('Refresh failed');
    };
    await expect(failingStorage.downloadFileById('f1')).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('trashFileById patches directly by ID without files.list and evicts cache only on matching ID (M-06)', async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const q = queryOf(url);
        requests.push({
          url,
          method,
          body: typeof init?.body === 'string' ? init.body : undefined,
        });

        if (q.includes("name='silent-memoirs'")) {
          return jsonResponse({ files: [{ id: 'root-id', mimeType: 'application/vnd.google-apps.folder' }] });
        }
        if (q.includes("name='emotionbook'")) {
          return jsonResponse({ files: [{ id: 'eb-id', mimeType: 'application/vnd.google-apps.folder' }] });
        }
        if (url.includes('pageSize=1000')) {
          return jsonResponse({
            files: [
              {
                id: 'current-id',
                name: '2026-12.age',
                mimeType: 'application/octet-stream',
                modifiedTime: '2026-12-20T00:00:00.000Z',
              },
            ],
          });
        }
        if (method === 'PATCH') {
          return jsonResponse({ trashed: true });
        }
        if (url.includes('/files/current-id?alt=media')) {
          return bytesResponse(new Uint8Array([1]));
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      })
    );

    const storage = new GoogleDriveStorage('tok-1');
    await storage.listDirectoryItems('emotionbook');
    requests.length = 0;

    // Trashing a duplicate old ID does not run files.list and preserves cache for 'current-id'.
    await storage.trashFileById('dup-old-id', 'emotionbook/2026-12.age');
    expect(requests).toEqual([
      {
        url: 'https://www.googleapis.com/drive/v3/files/dup-old-id',
        method: 'PATCH',
        body: JSON.stringify({ trashed: true }),
      },
    ]);

    requests.length = 0;
    await storage.downloadFile('emotionbook/2026-12.age');
    expect(requests).toEqual([
      {
        url: 'https://www.googleapis.com/drive/v3/files/current-id?alt=media',
        method: 'GET',
        body: undefined,
      },
    ]);

    // Trashing the matching ID evicts it from pathCache.
    await storage.trashFileById('current-id', 'emotionbook/2026-12.age');
    requests.length = 0;
    await storage.downloadFile('emotionbook/2026-12.age').catch(() => {});
    expect(requests.some((r) => r.url.includes('q='))).toBe(true);
  });

  it('includes HTTP status codes in errors, checks createFolder response, fails mid-pagination 404, and retries upload PATCH 404 as POST (L-01)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const q = queryOf(url);

        if (q.includes("name='silent-memoirs'")) {
          return jsonResponse({ files: [{ id: 'root-id', mimeType: 'application/vnd.google-apps.folder' }] });
        }
        if (q.includes("name='emotionbook'")) {
          return jsonResponse({ files: [{ id: 'eb-id', mimeType: 'application/vnd.google-apps.folder' }] });
        }
        if (url.includes('err-503')) {
          return new Response('', { status: 503, statusText: 'Service Unavailable' });
        }
        if (url.includes('pageSize=1000') && !url.includes('pageToken=')) {
          return jsonResponse({ nextPageToken: 'p2', files: [] });
        }
        if (url.includes('pageToken=p2')) {
          return new Response('', { status: 404 });
        }
        if (q.includes("name='new-folder'")) {
          return jsonResponse({ files: [] });
        }
        if (url === 'https://www.googleapis.com/drive/v3/files' && method === 'POST') {
          return new Response('', { status: 429, statusText: 'Too Many Requests' });
        }
        if (q.includes("name='retry.age'")) {
          return jsonResponse({ files: [{ id: 'stale-id', mimeType: 'application/octet-stream' }] });
        }
        if (url.includes('/upload/drive/v3/files/stale-id') && method === 'PATCH') {
          return new Response('', { status: 404 });
        }
        if (url.includes('/upload/drive/v3/files?uploadType=multipart') && method === 'POST') {
          return jsonResponse({ id: 'fresh-id', md5Checksum: 'm1', modifiedTime: '2026-12-23T00:00:00.000Z' });
        }
        if (url.includes('fail-upload')) {
          return new Response('', { status: 403 });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      })
    );

    const storage = new GoogleDriveStorage('tok-1');
    await expect(storage.downloadFileById('err-503')).rejects.toThrow(/\(503\)/);
    await expect(storage.listDirectoryItems('emotionbook')).rejects.toThrow(/\(404\)/);
    await expect(storage.uploadFile('new-folder/file.age', new Uint8Array([1]))).rejects.toThrow(/\(429\)/);

    const retried = await storage.uploadFile('emotionbook/retry.age', new Uint8Array([2]));
    expect(retried.id).toBe('fresh-id');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const q = queryOf(String(input));
        if (q.includes("name='silent-memoirs'")) {
          return jsonResponse({ files: [{ id: 'root-id', mimeType: 'application/vnd.google-apps.folder' }] });
        }
        if (q.includes("name='emotionbook'")) {
          return jsonResponse({ files: [{ id: 'eb-id', mimeType: 'application/vnd.google-apps.folder' }] });
        }
        if (q.includes("name='fail.age'")) {
          return jsonResponse({ files: [] });
        }
        return new Response('', { status: 403 });
      })
    );
    await expect(storage.uploadFile('emotionbook/fail.age', new Uint8Array([3]))).rejects.toThrow(/\(403\)/);
  });
});
