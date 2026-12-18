import { describe, expect, it, vi } from 'vitest';

import { KoboComicPolicyService } from './kobo-comic-policy.service';

function makeService(enabled: boolean, defaultDirection: 'ltr' | 'rtl' | null = null) {
  const readerPreferences = {
    findDefaultComicDirection: vi.fn().mockResolvedValue(defaultDirection),
    findComicDirections: vi.fn().mockResolvedValue(new Map([[40, 'rtl']])),
  };
  return new KoboComicPolicyService({ enabled, profile: 'clara', cacheMaxBytes: 1 } as never, readerPreferences as never);
}

describe('KoboComicPolicyService', () => {
  it('has no policy while conversion is off', async () => {
    await expect(makeService(false).forBook(7, 40)).resolves.toBeNull();
  });

  it('treats unsaved comic defaults as left to right, so saving them does not re-deliver every comic', async () => {
    expect(await makeService(true, null).forUser(7)).toEqual(await makeService(true, 'ltr').forUser(7));
  });

  it("adds the book's own direction where the reader chose one", async () => {
    const service = makeService(true, 'rtl');
    await expect(service.forBook(7, 40)).resolves.toEqual({ profileId: 'clara', defaultDirection: 'rtl', bookDirection: 'rtl' });
    await expect(service.forBook(7, 41)).resolves.toMatchObject({ bookDirection: null });
  });
});
