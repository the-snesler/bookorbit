import { compareArchiveEntryNames } from './archive-entry-sort';
import type { CbzZipEntry } from './cbz-zip-reader';

const COMIC_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']);

export function isComicImageName(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot !== -1 && COMIC_IMAGE_EXTENSIONS.has(name.substring(dot).toLowerCase());
}

export function isHiddenArchivePath(name: string): boolean {
  return name.split('/').some((part) => part.startsWith('.'));
}

/**
 * The pages of a CBZ in reading order. The web reader and the Kobo copy both number pages from this
 * list, so a page number saved by one opens the same page in the other.
 */
export function listCbzPages(entries: readonly CbzZipEntry[]): CbzZipEntry[] {
  return entries
    .filter((entry) => !entry.name.endsWith('/') && !isHiddenArchivePath(entry.name) && isComicImageName(entry.name))
    .filter((entry) => (entry.compression === 0 || entry.compression === 8) && entry.compressedSize > 0)
    .sort((a, b) => compareArchiveEntryNames(a.name, b.name));
}
