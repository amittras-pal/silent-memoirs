import { describe, expect, it, vi } from 'vitest';
import type { GoogleDriveStorage } from '../../../lib/storage';
import { createGoogleDriveGateway } from './driveGateway';

describe('createGoogleDriveGateway (WP-4)', () => {
  it('filters folders and delegates list/download/upload/trash under emotionbook/', async () => {
    const mockStorage = {
      listDirectoryItems: vi.fn(async () => [
        {
          id: 'dir-1',
          path: 'emotionbook/sub',
          name: 'sub',
          isFolder: true,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
        {
          id: 'f-1',
          path: 'emotionbook/2026-12.age',
          name: '2026-12.age',
          isFolder: false,
          updatedAt: '2026-12-22T00:00:00.000Z',
          md5Checksum: 'abc',
          size: 123,
        },
      ]),
      downloadFileById: vi.fn(async (id: string) =>
        id === 'f-1' ? new Uint8Array([1, 2, 3]) : null
      ),
      uploadFile: vi.fn(async () => ({
        id: 'f-2',
        md5Checksum: 'def',
        modifiedTime: '2026-12-22T01:00:00.000Z',
      })),
      trashFile: vi.fn(async () => {}),
      trashFileById: vi.fn(async () => {}),
    } as unknown as GoogleDriveStorage;

    const gateway = createGoogleDriveGateway(mockStorage);
    const list = await gateway.list();
    expect(mockStorage.listDirectoryItems).toHaveBeenCalledWith('emotionbook');
    expect(list).toEqual([
      {
        name: '2026-12.age',
        id: 'f-1',
        md5Checksum: 'abc',
        modifiedTime: '2026-12-22T00:00:00.000Z',
        size: 123,
      },
    ]);

    expect(await gateway.download(list[0])).toEqual(new Uint8Array([1, 2, 3]));
    await expect(gateway.download({ ...list[0], id: 'missing' })).rejects.toThrow(/not found/);

    const uploaded = await gateway.upload('2026-12.age', new Uint8Array([9, 9]));
    expect(mockStorage.uploadFile).toHaveBeenCalledWith(
      'emotionbook/2026-12.age',
      new Uint8Array([9, 9])
    );
    expect(uploaded).toEqual({
      name: '2026-12.age',
      id: 'f-2',
      md5Checksum: 'def',
      modifiedTime: '2026-12-22T01:00:00.000Z',
      size: 2,
    });

    await gateway.trash(list[0]);
    expect(mockStorage.trashFileById).toHaveBeenCalledWith('f-1', 'emotionbook/2026-12.age');
    expect(mockStorage.trashFile).not.toHaveBeenCalled();
  });
});
