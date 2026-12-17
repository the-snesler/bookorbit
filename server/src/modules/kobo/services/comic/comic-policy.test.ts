import { describe, expect, it } from 'vitest';

import {
  comicKoboLocation,
  comicPageFromPath,
  comicPageName,
  comicPolicyKey,
  resolveComicDirection,
  restoreComicPolicy,
  storeComicPolicy,
  type ComicPolicy,
} from './comic-policy';

const POLICY: ComicPolicy = { profileId: 'libra-colour', bookDirection: null, defaultDirection: null };

describe('resolveComicDirection', () => {
  it.each([
    ['a direction chosen for the book', { bookDirection: 'ltr', defaultDirection: 'rtl' }, 'YesAndRightToLeft', 'ltr'],
    ['ComicInfo right-to-left over the default', { bookDirection: null, defaultDirection: 'ltr' }, 'YesAndRightToLeft', 'rtl'],
    ['ComicInfo saying it is not manga over the default', { bookDirection: null, defaultDirection: 'rtl' }, 'No', 'ltr'],
    ['the default when ComicInfo only says manga', { bookDirection: null, defaultDirection: 'rtl' }, 'Yes', 'rtl'],
    ['the default when there is no ComicInfo', { bookDirection: null, defaultDirection: 'rtl' }, null, 'rtl'],
    ['left to right when nothing is set', { bookDirection: null, defaultDirection: null }, 'Unknown', 'ltr'],
    ['ComicInfo values in any case', { bookDirection: null, defaultDirection: null }, ' yesandrighttoleft ', 'rtl'],
  ] as const)('takes %s', (_name, policy, manga, expected) => {
    expect(resolveComicDirection(policy, manga)).toBe(expected);
  });
});

describe('comicPolicyKey', () => {
  it('changes with every choice that changes the copy', () => {
    const keys = new Set([
      comicPolicyKey(POLICY),
      comicPolicyKey({ ...POLICY, profileId: 'clara' }),
      comicPolicyKey({ ...POLICY, bookDirection: 'rtl' }),
      comicPolicyKey({ ...POLICY, defaultDirection: 'rtl' }),
      comicPolicyKey({ ...POLICY, bookDirection: 'ltr' }),
    ]);
    expect(keys.size).toBe(5);
  });

  it('is stable for the same policy', () => {
    expect(comicPolicyKey({ ...POLICY })).toBe(comicPolicyKey(POLICY));
  });
});

describe('stored comic policies', () => {
  it('round-trips a policy through the delivery record', () => {
    const stored = storeComicPolicy({ ...POLICY, bookDirection: 'rtl' });
    expect(stored.policyKey).toBe(comicPolicyKey({ ...POLICY, bookDirection: 'rtl' }));
    expect(restoreComicPolicy(stored)).toEqual({ ...POLICY, bookDirection: 'rtl' });
  });

  it('refuses a record without a policy or with a profile this build does not know', () => {
    expect(restoreComicPolicy(undefined)).toBeNull();
    expect(restoreComicPolicy({ ...storeComicPolicy(POLICY), profileId: 'kindle' })).toBeNull();
  });
});

describe('comic page names', () => {
  it('names a page after its place in the source', () => {
    expect(comicPageName(7)).toBe('page-0007');
    expect(comicPageName(12345)).toBe('page-12345');
  });

  it('reads the page back from a location the device reports', () => {
    expect(comicPageFromPath('OEBPS/pages/page-0042.xhtml')).toBe(42);
    expect(comicPageFromPath('pages/page-0042.xhtml#top')).toBe(42);
    expect(comicPageFromPath('page-12345.xhtml')).toBe(12345);
    expect(comicPageFromPath('OEBPS/pages/page-0000.xhtml')).toBeNull();
    expect(comicPageFromPath('OEBPS/text/chapter-0042.xhtml')).toBeNull();
    expect(comicPageFromPath('OEBPS/images/page-0042.jpg')).toBeNull();
  });

  it('places a Kobo bookmark on a page the way Nickel reports it', () => {
    expect(comicKoboLocation(26)).toEqual({ source: 'OEBPS/pages/page-0026.xhtml', value: 'kobo.1.1', contentSourceProgressPercent: 0 });
    expect(comicPageFromPath(comicKoboLocation(26).source)).toBe(26);
  });
});
