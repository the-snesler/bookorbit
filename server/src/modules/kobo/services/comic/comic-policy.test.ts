import { describe, expect, it } from 'vitest';

import {
  comicKoboLocation,
  comicPageFromPath,
  comicPolicyKey,
  resolveComicDirection,
  restoreComicPolicy,
  storeComicPolicy,
  type ComicPolicy,
} from './comic-policy';

const POLICY: ComicPolicy = { profileId: 'libra-colour', bookDirection: null, defaultDirection: null };

describe('comic policy', () => {
  it.each([
    [{ bookDirection: 'ltr', defaultDirection: 'rtl' }, 'YesAndRightToLeft', 'ltr'],
    [{ bookDirection: null, defaultDirection: 'ltr' }, ' yesandrighttoleft ', 'rtl'],
    [{ bookDirection: null, defaultDirection: 'rtl' }, 'No', 'ltr'],
    [{ bookDirection: null, defaultDirection: 'rtl' }, 'Yes', 'rtl'],
    [{ bookDirection: null, defaultDirection: null }, null, 'ltr'],
  ] as const)('resolves %o with ComicInfo %s to %s', (policy, manga, expected) => {
    expect(resolveComicDirection(policy, manga)).toBe(expected);
  });

  it('keys every choice that changes the copy, and round-trips through the delivery record', () => {
    const variants = [
      POLICY,
      { ...POLICY, profileId: 'clara' },
      { ...POLICY, bookDirection: 'rtl' },
      { ...POLICY, defaultDirection: 'rtl' },
    ] as const;
    expect(new Set(variants.map(comicPolicyKey)).size).toBe(variants.length);

    expect(restoreComicPolicy(storeComicPolicy(variants[2]))).toEqual(variants[2]);
    expect(restoreComicPolicy(undefined)).toBeNull();
    expect(restoreComicPolicy({ ...storeComicPolicy(POLICY), profileId: 'kindle' })).toBeNull();
  });

  it('maps pages to and from the locations Nickel reports', () => {
    expect(comicKoboLocation(26)).toEqual({ source: 'OEBPS/pages/page-0026.xhtml', value: 'kobo.1.1', contentSourceProgressPercent: 0 });
    expect(comicPageFromPath('OEBPS/pages/page-0026.xhtml#top')).toBe(26);
    expect(comicPageFromPath('page-12345.xhtml')).toBe(12345);
    expect(comicPageFromPath('OEBPS/pages/page-0000.xhtml')).toBeNull();
    expect(comicPageFromPath('OEBPS/images/page-0042.jpg')).toBeNull();
  });
});
