/**
 * The formats a Kobo can hold a book's progress against: EPUBs, delivered as they are or as kepubs,
 * and comics, delivered as a converted copy. A format left out here drops a device's progress and
 * reading time for the book without a word.
 */
export const KOBO_READING_FORMATS = ['epub', 'kepub', 'cbz'] as const;
