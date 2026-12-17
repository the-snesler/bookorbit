import { describe, expect, it, vi } from 'vitest';

import { KoboComicPolicyService } from './kobo-comic-policy.service';

function makeService(config: { enabled: boolean; profile?: string; koboSpans?: boolean }, defaultDirection: 'ltr' | 'rtl' | null = null) {
  const readerPreferences = {
    findDefaultComicDirection: vi.fn().mockResolvedValue(defaultDirection),
    findComicDirections: vi.fn().mockResolvedValue(new Map([[40, 'rtl']])),
  };
  const service = new KoboComicPolicyService(
    { profile: 'libra-colour', koboSpans: false, cacheMaxBytes: 1, ...config } as never,
    readerPreferences as never,
  );
  return { service, readerPreferences };
}

describe('KoboComicPolicyService', () => {
  it('has no policy while conversion is off', async () => {
    const { service, readerPreferences } = makeService({ enabled: false });

    expect(service.enabled).toBe(false);
    await expect(service.forUser(7)).resolves.toBeNull();
    await expect(service.forBook(7, 40)).resolves.toBeNull();
    expect(readerPreferences.findDefaultComicDirection).not.toHaveBeenCalled();
  });

  it('treats a user without comic defaults like one whose defaults read left to right', async () => {
    const unsaved = await makeService({ enabled: true }, null).service.forUser(7);
    const saved = await makeService({ enabled: true }, 'ltr').service.forUser(7);

    expect(unsaved).toEqual(saved);
    expect(unsaved).toEqual({ profileId: 'libra-colour', koboSpans: false, defaultDirection: 'ltr' });
  });

  it("adds the book's own direction, where the reader chose one", async () => {
    const { service, readerPreferences } = makeService({ enabled: true, profile: 'clara', koboSpans: true }, 'rtl');

    await expect(service.forBook(7, 40)).resolves.toEqual({ profileId: 'clara', koboSpans: true, defaultDirection: 'rtl', bookDirection: 'rtl' });
    await expect(service.forBook(7, 41)).resolves.toMatchObject({ bookDirection: null });
    expect(readerPreferences.findComicDirections).toHaveBeenCalledWith(7, [40]);
  });

  it('falls back to a known profile when the configured one is unknown', async () => {
    await expect(makeService({ enabled: true, profile: 'kindle' }).service.forUser(7)).resolves.toMatchObject({ profileId: 'libra-colour' });
  });
});
