import { describe, expect, it } from 'vitest';

import type { CbzZipEntry } from './cbz-zip-reader';
import { listCbzPages } from './comic-pages';

function entry(name: string, overrides: Partial<CbzZipEntry> = {}): CbzZipEntry {
  return { name, compression: 8, compressedSize: 10, uncompressedSize: 20, localHeaderOffset: 0, dataStart: 0, ...overrides };
}

describe('listCbzPages', () => {
  it('keeps readable images in natural reading order', () => {
    const pages = listCbzPages([entry('Vol 1/page 10.jpg'), entry('Vol 1/page 2.PNG'), entry('Vol 1/page 1.webp'), entry('Vol 1/page 1b.jpg')]);
    expect(pages.map((page) => page.name)).toEqual(['Vol 1/page 1.webp', 'Vol 1/page 1b.jpg', 'Vol 1/page 2.PNG', 'Vol 1/page 10.jpg']);
  });

  it('leaves out folders, hidden files, metadata, empty entries and compression the reader cannot inflate', () => {
    const pages = listCbzPages([
      entry('Vol 1/'),
      entry('__MACOSX/.page 1.jpg'),
      entry('.hidden/page 1.jpg'),
      entry('ComicInfo.xml'),
      entry('page 1.jpg', { compressedSize: 0 }),
      entry('page 2.jpg', { compression: 14 }),
      entry('page 3.jpg', { compression: 0 }),
    ]);
    expect(pages.map((page) => page.name)).toEqual(['page 3.jpg']);
  });
});
