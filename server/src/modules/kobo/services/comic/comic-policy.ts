import { isKoboComicProfileId, type KoboComicProfileId } from './comic-profiles';

export type ComicDirection = 'ltr' | 'rtl';

/**
 * Bump when the bytes a policy produces change (page markup, image settings, archive layout). It is
 * part of the delivery hash, so every comic is converted again and re-announced to devices.
 */
export const COMIC_RENDITION_VERSION = 1;

/** Everything a user can choose that changes a comic's Kobo copy. */
export interface ComicPolicy {
  profileId: KoboComicProfileId;
  koboSpans: boolean;
  /** The web reader's direction for this book, set only when the reader chose one. */
  bookDirection: ComicDirection | null;
  /** The web reader's default direction for comics. */
  defaultDirection: ComicDirection | null;
}

export function comicPolicyKey(policy: ComicPolicy): string {
  return [
    `v${COMIC_RENDITION_VERSION}`,
    policy.profileId,
    policy.koboSpans ? 'spans' : 'plain',
    `book=${policy.bookDirection ?? 'auto'}`,
    `default=${policy.defaultDirection ?? 'auto'}`,
  ].join('|');
}

export function parseComicDirection(value: unknown): ComicDirection | null {
  return value === 'ltr' || value === 'rtl' ? value : null;
}

/**
 * A direction the reader chose for the book wins, then what the archive's ComicInfo says, then the
 * reader's default for comics. ComicInfo `Yes` only says the book is manga, not which way it reads.
 */
export function resolveComicDirection(
  policy: Pick<ComicPolicy, 'bookDirection' | 'defaultDirection'>,
  comicInfoManga: string | null,
): ComicDirection {
  if (policy.bookDirection) return policy.bookDirection;
  const manga = comicInfoManga?.trim().toLowerCase();
  if (manga === 'yesandrighttoleft') return 'rtl';
  if (manga === 'no') return 'ltr';
  return policy.defaultDirection ?? 'ltr';
}

/** The name a source page gets inside the Kobo copy. If a Kobo bookmark names the page file, the page number can be read back from it. */
export function comicPageName(sourcePage: number): string {
  return `page-${String(sourcePage).padStart(4, '0')}`;
}

export function comicPageFromPath(path: string): number | null {
  const match = /(?:^|\/)page-(\d+)\.xhtml(?:#.*)?$/.exec(path);
  if (!match) return null;
  const page = Number(match[1]);
  return Number.isSafeInteger(page) && page > 0 ? page : null;
}

/** The delivery format of a comic's Kobo copy. Kept apart from `kepub` so no KoboSpan or annotation path treats it as a converted EPUB. */
export const COMIC_DELIVERY_FORMAT = 'comic_fxl';

export interface StoredComicPolicy {
  policyKey: string;
  profileId: string;
  koboSpans: boolean;
  bookDirection: ComicDirection | null;
  defaultDirection: ComicDirection | null;
}

export function storeComicPolicy(policy: ComicPolicy): StoredComicPolicy {
  return { policyKey: comicPolicyKey(policy), ...policy };
}

export function restoreComicPolicy(stored: StoredComicPolicy | undefined): ComicPolicy | null {
  if (!stored || !isKoboComicProfileId(stored.profileId)) return null;
  return {
    profileId: stored.profileId,
    koboSpans: stored.koboSpans,
    bookDirection: parseComicDirection(stored.bookDirection),
    defaultDirection: parseComicDirection(stored.defaultDirection),
  };
}
